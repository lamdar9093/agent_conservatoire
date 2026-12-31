// Copie de secours : la base principale (DATABASE_URL) est le PostgreSQL du VPS, et COPIE_URL (Neon) en garde une copie.
// - Au démarrage, si la base principale est toute neuve (première bascule, ou disque du VPS perdu), elle est remplie depuis la copie.
//   Tant que la copie ne répond pas, la plateforme reste en pause : elle ne démarre jamais sur une base vide.
// - Ensuite, toutes les 5 minutes, on regarde (sur le VPS seulement) si quelque chose a changé ; si oui, on copie vers Neon,
//   une fois par heure au plus. Neon ne se réveille donc que pour une vraie copie : son quota mensuel est préservé.
// - Si Neon ne répond pas (quota atteint…), la plateforme continue normalement ; la copie est retentée une heure plus tard.
// Copie immédiate à la main : docker compose exec app node plateforme/local/copie.mjs
import { fileURLToPath } from "node:url";
import pg from "pg";

const TABLE = `create table if not exists documents (
  collection text not null, id text not null, data jsonb not null,
  cree_le timestamptz not null default now(), modifie_le timestamptz not null default now(),
  primary key (collection, id))`;
// Empreinte du contenu : la même des deux côtés veut dire « copie identique ».
const EMPREINTE = `md5(coalesce(string_agg(md5(collection || '/' || id || '/' || data::text), '' order by collection collate "C", id collate "C"), '')) as empreinte,
  count(*)::int as total, (count(*) filter (where collection = 'membres'))::int as membres`;

async function avec(url, faire) {
  const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 15000, query_timeout: 60000 });
  c.on("error", () => { /* connexion coupée : la requête en cours échoue d'elle-même */ });
  await c.connect();
  try { return await faire(c); } finally { await c.end().catch(() => {}); }
}

/* Tout le contenu et son empreinte, lus au même instant. */
async function lireTout(c) {
  return (await c.query(`with d as materialized (select * from documents)
    select coalesce(jsonb_agg(to_jsonb(d)), '[]'::jsonb)::text as contenu, ${EMPREINTE} from d`)).rows[0];
}

/* Rend la table identique à la source, en une seule transaction : tout passe, ou rien ne change. */
async function rendreIdentique(c, source) {
  const lignes = "jsonb_to_recordset($1::jsonb) as s(collection text, id text, data jsonb, cree_le timestamptz, modifie_le timestamptz)";
  await c.query("begin");
  try {
    await c.query(`delete from documents d where not exists (select 1 from ${lignes} where s.collection = d.collection and s.id = d.id)`, [source.contenu]);
    await c.query(`insert into documents (collection, id, data, cree_le, modifie_le) select s.collection, s.id, s.data, s.cree_le, s.modifie_le from ${lignes}
      on conflict (collection, id) do update set data = excluded.data, modifie_le = excluded.modifie_le where documents.data is distinct from excluded.data`, [source.contenu]);
    const fait = (await c.query(`select ${EMPREINTE} from documents`)).rows[0];
    if (fait.empreinte !== source.empreinte) throw new Error("la copie ne correspond pas à l'original (" + fait.total + " documents au lieu de " + source.total + ")");
    await c.query("commit");
  } catch (e) { await c.query("rollback").catch(() => {}); throw e; }
}

export function creerCopie(principale, copie, { intervalle = 3600000 } = {}) {
  if (principale === copie) throw new Error("COPIE_URL doit être une autre base que DATABASE_URL.");
  let enCours = null;

  async function preparer(c) {
    await c.query(TABLE);
    await c.query(`create table if not exists copie_etat (
      id int primary key default 1 check (id = 1), empreinte text, reussie_le timestamptz, tentee_le timestamptz, erreur text, alerte_le timestamptz)`);
  }
  async function lireEtat(c) { return (await c.query("select * from copie_etat")).rows[0] || null; }

  /* Au démarrage : remplit une base principale toute neuve depuis la copie. Renvoie le nombre de documents repris (0 : rien à faire). */
  async function restaurerSiVide() {
    return avec(principale, async (p) => {
      await preparer(p);
      // Seule une copie réussie (ou une reprise) prouve que cette base a déjà servi : une tentative ratée sur une base vide ne compte pas.
      if ((await lireEtat(p))?.reussie_le) return 0;
      if ((await p.query("select 1 from documents limit 1")).rows[0]) { await p.query("insert into copie_etat (id) values (1) on conflict do nothing"); return 0; }
      const source = await avec(copie, lireTout);
      if (!source.membres) throw new Error("la copie de secours ne contient aucun membre : démarrage refusé sur une base vide");
      await rendreIdentique(p, source);
      await p.query("insert into copie_etat (id, empreinte, reussie_le) values (1, $1, now()) on conflict do nothing", [source.empreinte]);
      await p.query("update copie_etat set empreinte = $1, reussie_le = now(), erreur = null, alerte_le = null", [source.empreinte]);
      return source.total;
    });
  }

  /* Copie vers la base de secours si quelque chose a changé (une fois par heure au plus, sauf « force »). */
  async function copier(force) {
    return avec(principale, async (p) => {
      await preparer(p);
      const etat = (await lireEtat(p)) || {};
      if (!force && etat.tentee_le && Date.now() - etat.tentee_le.getTime() < intervalle) return { fait: false };
      const source = await lireTout(p);
      if (!force && source.empreinte === etat.empreinte) return { fait: false };
      await p.query("insert into copie_etat (id, tentee_le) values (1, now()) on conflict (id) do update set tentee_le = now()");
      try {
        await avec(copie, async (c) => {
          await c.query(TABLE);
          // Garde-fou : ne jamais écraser une bonne copie avec une base vide ou à moitié perdue.
          const avant = (await c.query("select count(*)::int as n from documents")).rows[0].n;
          if (!source.membres || source.total < avant / 2) throw new Error("copie refusée : la base principale n'a que " + source.total + " documents, la copie en a " + avant);
          await rendreIdentique(c, source);
        });
      } catch (e) {
        await p.query("update copie_etat set erreur = $1", [e.message]);
        return { fait: false, erreur: e.message, premiere: !etat.erreur };
      }
      await p.query("update copie_etat set empreinte = $1, reussie_le = now(), erreur = null, alerte_le = null", [source.empreinte]);
      return { fait: true, total: source.total };
    });
  }

  return {
    restaurerSiVide,
    /* Une seule copie à la fois. */
    copier(force) { return enCours || (enCours = copier(force).finally(() => { enCours = null; })); },
    async etat() {
      const e = await avec(principale, async (p) => { await preparer(p); return lireEtat(p); });
      return { reussieLe: e && e.reussie_le ? e.reussie_le.getTime() : null, erreur: (e && e.erreur) || null };
    },
    /* Vrai une seule fois quand les copies échouent depuis plus d'un jour : l'admin est alors prévenu. */
    async alerteAEnvoyer() {
      return avec(principale, async (p) => (await p.query(`update copie_etat set alerte_le = now()
        where erreur is not null and alerte_le is null and coalesce(reussie_le, '-infinity') < now() - interval '1 day' returning 1`)).rowCount > 0);
    }
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.env.DATABASE_URL || !process.env.COPIE_URL) { console.error("DATABASE_URL et COPIE_URL sont nécessaires."); process.exit(1); }
  const r = await creerCopie(process.env.DATABASE_URL, process.env.COPIE_URL).copier(true).catch((e) => ({ erreur: e.message }));
  if (r.erreur) { console.error("Copie impossible : " + r.erreur); process.exit(1); }
  console.log("Copie faite et vérifiée : " + r.total + " documents.");
}
