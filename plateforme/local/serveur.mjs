// Serveur de la plateforme du Conservatoire.
// Lancement : npm start (depuis le dossier agent_conservatoire), puis http://localhost:8080
// - sert le dossier plateforme/ (avec la lecture par morceaux pour l'audio) ;
// - injecte l'adaptateur (claude-local.js) dans la page principale, sans modifier index.html ;
// - garde les données dans PostgreSQL (Neon) si DATABASE_URL est défini dans .env, sinon dans donnees/ ;
//   les audios des Taris enregistrés vont dans AUDIOS_DIR (volume Docker en production) ;
// - connexion obligatoire : chaque membre a son compte (mot de passe temporaire, puis personnel) ;
//   un membre ne lit que ce qui le concerne, seul un administrateur modifie ;
// - prévient les pages ouvertes à chaque modification (Server-Sent Events).
import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { ouvrirStockage, nomValide } from "./stockage.mjs";
import { creerComptes, COOKIE, DUREE_SESSION } from "./comptes.mjs";
import { creerNotifications } from "./notifications.mjs";
import { creerPause } from "./pause.mjs";
import { creerCopie } from "./copie.mjs";

const ICI = path.dirname(fileURLToPath(import.meta.url));
const PLATEFORME = path.resolve(ICI, "..");
const PORT = Number(process.env.PORT) || 8080;
// Adresse publique utilisée dans les liens envoyés aux membres (ex. https://conservatoire.exemple.org).
const PUBLIC_URL = (process.env.PUBLIC_URL || "").replace(/\/+$/, "");

const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".mp3": "audio/mpeg",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".svg": "image/svg+xml", ".webp": "image/webp",
  ".pdf": "application/pdf", ".md": "text/markdown; charset=utf-8", ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json; charset=utf-8"
};
/* Rôles et permissions. Chaque fonctionnalité réservée a sa permission ; un rôle reçoit la liste de ses permissions.
   Pour une nouvelle fonctionnalité : créer sa permission ici, l'attribuer aux rôles voulus, et la vérifier côté serveur.
   - membre        : lecture seule de ce qui le concerne
   - conservatoire : « suivi » = séances (appel, retards, motifs d'absence, sanctions, Tari), évaluations, bilan
   - admin         : tout (accès des membres, numéros WhatsApp, membres, rappels, dahira, khassidas, réglages) */
const ROLES = { membre: new Set(), conservatoire: new Set(["suivi"]), admin: null };
// Collection -> permission nécessaire pour la modifier et la lire en entier (sinon : administrateur seulement).
const PERMISSION_COLLECTION = { seances: "suivi", evaluations: "suivi", evenementsDahira: "suivi", dispositions: "suivi" };
const roleDe = (sess) => (sess.admin ? "admin" : sess.conservatoire ? "conservatoire" : "membre");
const peut = (sess, perm) => { const r = ROLES[roleDe(sess)]; return r === null || (!!perm && r.has(perm)); };
// Collections lisibles par un membre (les autres sont réservées à l'administrateur).
const LECTURE_MEMBRE = new Set(["membres", "seances", "khassidas", "dahiras", "programmes", "evaluations", "chants", "reglages", "taris", "audiosSeances", "commentairesAudios", "lectures", "evenementsDahira", "dispositions", "prevenances"]);
// Fichiers accessibles sans connexion (le logo et les icônes de /marque/ aussi : page de connexion, onglet, écran d'accueil).
const PUBLICS = new Set(["/connexion.html", "/local/connexion.js", "/favicon.ico", "/sw.js"]);
const estPublic = (rel) => PUBLICS.has(rel) || /^\/marque\/[\w.-]+$/.test(rel);

// En production (Docker sur le VPS), les données doivent être dans PostgreSQL : un conteneur n'a pas de disque durable.
if (process.env.NODE_ENV === "production" && !process.env.DATABASE_URL) {
  console.error("DATABASE_URL manquant : en production, la plateforme a besoin de la base PostgreSQL (Neon). Voir .env.");
  process.exit(1);
}
/* Le serveur répond tout de suite, avant même la base de données. Tant qu'elle ne répond pas (quota mensuel de Neon atteint, panne),
   les membres voient la page de pause au lieu d'une erreur 404 (demande de l'utilisateur, 31 décembre 2026) ; elle est réessayée
   chaque minute et la plateforme revient seule. Une base qui tombe en cours de route donne la même page. Voir pause.mjs. */
const pause = creerPause(PLATEFORME, Number(process.env.DELAI_ESSAI_BASE || 60000));
let traiter = null; // traitement normal des demandes, posé à la fin du démarrage
http.createServer((req, res) => {
  const enPause = !traiter || pause.active;
  // Contrôle de santé (Docker) et page de pause : toujours 200, sans session ni base (un conteneur « malade » donnerait un 404 de Traefik).
  if (req.url.split("?")[0] === "/api/sante") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    return res.end(JSON.stringify({ ok: true, pause: enPause }));
  }
  return enPause ? pause.repondre(req, res) : traiter(req, res);
}).listen(PORT);

const stock = await pause.insister(ouvrirStockage);
const verifierBase = () => stock.verifier();
/* Copie de secours chez Neon (COPIE_URL), quand la base principale est le PostgreSQL du VPS. Une base principale toute neuve est
   d'abord remplie depuis cette copie ; tant que la copie ne répond pas, page de pause (jamais de démarrage sur une base vide). Voir copie.mjs. */
const copie = process.env.DATABASE_URL && process.env.COPIE_URL
  ? creerCopie(process.env.DATABASE_URL, process.env.COPIE_URL, { intervalle: Number(process.env.INTERVALLE_COPIE || 3600000) }) : null;
if (copie) {
  const repris = await pause.insister(() => copie.restaurerSiVide());
  if (repris) console.log("Base principale remplie depuis la copie de secours : " + repris + " documents, contenu vérifié.");
}

/* Audios des Taris enregistrés par les membres : fichiers sur le disque (pas dans la base).
   En production (Docker), AUDIOS_DIR est un volume gardé d'un déploiement à l'autre (voir docker-compose.yml).
   En local : le dossier audios-taris/ à la racine (exclu de git). */
const AUDIOS = path.resolve(process.env.AUDIOS_DIR || path.resolve(ICI, "..", "..", "audios-taris"));
try {
  await fsp.mkdir(AUDIOS, { recursive: true });
  await fsp.access(AUDIOS, fs.constants.W_OK);
  // Réceptions interrompues lors d'un arrêt précédent.
  for (const f of await fsp.readdir(AUDIOS)) if (f.startsWith(".recu-")) await fsp.rm(path.join(AUDIOS, f), { force: true });
} catch (e) { console.error("Dossier des audios des Taris inaccessible (" + AUDIOS + ") : " + e.message); }
/* Audios des répétitions (enregistrés par le Conservatoire pendant une séance) : sous-dossier seances/ du même volume. */
const AUDIOS_SEANCES = path.join(AUDIOS, "seances");
try {
  await fsp.mkdir(AUDIOS_SEANCES, { recursive: true });
  for (const f of await fsp.readdir(AUDIOS_SEANCES)) if (f.startsWith(".recu-")) await fsp.rm(path.join(AUDIOS_SEANCES, f), { force: true });
} catch (e) { console.error("Dossier des audios des répétitions inaccessible (" + AUDIOS_SEANCES + ") : " + e.message); }
/* ffmpeg (présent dans l'image Docker) convertit chaque envoi en m4a (AAC) : lisible sur tous les téléphones,
   y compris un iPhone qui écoute un enregistrement fait sur Android. Sans ffmpeg, le fichier est gardé tel quel. */
const FFMPEG = process.env.FFMPEG || "ffmpeg";
const ffmpegDispo = await new Promise((ok) => {
  try {
    const p = spawn(FFMPEG, ["-version"], { stdio: "ignore" });
    p.on("error", () => ok(false));
    p.on("exit", (c) => ok(c === 0));
  } catch { ok(false); }
});

/* Chaque page de khassida du code porte sa fiche (plateforme/khassidas/<dossier>/fiche.json).
   Au démarrage, une fiche absente de la liste y est ajoutée ; pour une fiche déjà présente, seuls les champs
   manquants sont complétés (ex. le kourel) : ce qui a été modifié sur la plateforme n'est jamais écrasé. */
const khassidasAuDepart = (await pause.insister(() => stock.lireCollection("khassidas"), verifierBase)).length, khassidasNouveaux = [];
for (const dossier of await fsp.readdir(path.join(PLATEFORME, "khassidas")).catch(() => [])) {
  try {
    const { id, ...fiche } = JSON.parse(await fsp.readFile(path.join(PLATEFORME, "khassidas", dossier, "fiche.json"), "utf8"));
    const actuel = id ? await stock.lireDoc("khassidas", id) : null;
    if (id && !actuel) {
      await stock.ecrireDoc("khassidas", id, { ...fiche, ajouteLe: Date.now() }); console.log("Khassida ajouté à la liste : " + fiche.titre);
      // Annoncé aux membres (pas lors de la toute première installation, où tout le répertoire arrive d'un coup).
      if (khassidasAuDepart) khassidasNouveaux.push(id);
    }
    else if (actuel) {
      const manque = Object.fromEntries(Object.entries(fiche).filter(([k]) => actuel[k] === undefined));
      if (Object.keys(manque).length) await stock.fusionnerDoc("khassidas", id, manque);
    }
  } catch { /* dossier sans fiche */ }
}
const comptes = creerComptes(stock);
const notifs = await pause.insister(() => creerNotifications(stock, { sujet: PUBLIC_URL.startsWith("https://") ? PUBLIC_URL : "https://conservatoire.mthbichri.ca" }), verifierBase);

/* Nouveau khassida : chaque membre qui peut le voir (son kourel ; Conservatoire, Discipline et admin : tous) est prévenu,
   une minute après l'ajout (le temps de corriger une faute de frappe) ; plusieurs ajouts rapprochés partent ensemble. */
const khassidasAAnnoncer = new Map(); let minuterieKhassidas = null;
function annoncerKhassida(id, par) {
  khassidasAAnnoncer.set(id, par || "");
  clearTimeout(minuterieKhassidas);
  minuterieKhassidas = setTimeout(() => envoyerAnnoncesKhassidas().catch((e) => console.error(e)), Number(process.env.DELAI_NOTIF_KHASSIDA || 60000));
}
async function envoyerAnnoncesKhassidas() {
  const lot = [...khassidasAAnnoncer]; khassidasAAnnoncer.clear();
  const membres = new Map((await stock.lireCollection("membres")).map((d) => [d.id, d.data]));
  const pour = new Map();   // membre -> khassidas qu'il peut voir
  const khs = [];
  for (const [id, par] of lot) { const kh = await stock.lireDoc("khassidas", id); if (kh) khs.push({ id, par, kh }); }
  for (const c of await stock.lireCollection("_comptes")) {
    const m = membres.get(c.id); if (!m || !actif(m)) continue;
    const tout = c.data.admin || c.data.conservatoire || c.data.discipline;
    for (const x of khs) {
      const ks = KOURELS[x.kh.kourel];
      if (c.id !== x.par && (tout || !ks || ks.some((k) => m[k]))) (pour.get(c.id) || pour.set(c.id, []).get(c.id)).push(x);
    }
  }
  const groupes = new Map();   // même liste de khassidas -> mêmes destinataires
  for (const [mid, l] of pour) { const cle = l.map((x) => x.id).join(","); (groupes.get(cle) || groupes.set(cle, { l, membres: [] }).get(cle)).membres.push(mid); }
  for (const { l, membres: dest } of groupes.values()) {
    const un = l.length === 1;
    await notifs.notifier(dest, {
      titre: un ? "📖 Nouveau khassida" : "📖 " + l.length + " nouveaux khassidas",
      texte: un ? l[0].kh.titre + (l[0].kh.ere ? " (ère " + l[0].kh.ere + ")" : "") + (l[0].kh.page ? " est sur la plateforme : texte, phonétique, traduction et audio." : " a été ajouté au répertoire.")
        : l.map((x) => x.kh.titre).join(", ") + " ont été ajoutés au répertoire.",
      url: un ? "/#khassida/" + encodeURIComponent(l[0].id) : "/#khassidas"
    });
  }
}
if (khassidasNouveaux.length) for (const id of khassidasNouveaux) annoncerKhassida(id, "");

/* ---------- Notifications : qui prévenir, et le chiffre de la pastille sur l'icône ---------- */
async function lecteursTaris(sauf) {
  return (await stock.lireCollection("_comptes")).filter((d) => (d.data.admin || d.data.conservatoire) && d.id !== sauf).map((d) => d.id);
}
async function admins() { return (await stock.lireCollection("_comptes")).filter((d) => d.data.admin).map((d) => d.id); }
const actif = (m) => !!m && (m.statut || (m.actif === false ? "pause" : "actif")) === "actif";
/* Pastille de l'icône : Taris à enregistrer, Taris à écouter (Conservatoire), demandes d'accès (admin). */
async function badgePour(membre) {
  const c = (await stock.lireDoc("_comptes", membre)) || {}, suivi = !!(c.admin || c.conservatoire);
  const seances = await stock.lireCollection("seances"), taris = new Map((await stock.lireCollection("taris")).map((d) => [d.id, d.data]));
  const membres = new Map((await stock.lireCollection("membres")).map((d) => [d.id, d.data]));
  let n = 0;
  for (const { id: sid, data: s } of seances) {
    for (const mid of s.participants || []) {
      if (!tariConcerneServeur(s, mid) || etatTariServeur(s, mid) === "maitrise" || !actif(membres.get(mid))) continue;
      const envois = (taris.get(sid + "~" + mid) || {}).envois || [], dernier = envois[envois.length - 1];
      const enAttente = dernier && !dernier.verdict;
      if (mid === membre && !enAttente) n++;
      else if (suivi && mid !== membre && enAttente && !(priseActive(dernier) && dernier.prise.par !== membre)) n++;
    }
  }
  // Taris libres : à écouter pour le Conservatoire (jamais le sien, ni celui qu'un autre écoute).
  if (suivi) for (const [, d] of taris) {
    if (!d.libre || d.membre === membre || !actif(membres.get(d.membre))) continue;
    const l = d.envois || [], e = l[l.length - 1];
    if (e && !e.verdict && !(priseActive(e) && e.prise.par !== membre)) n++;
  }
  if (c.admin) n += Object.keys((await comptes.demandes()) || {}).length;
  if (suivi) {
    const dw = (((await stock.lireDoc("reglages", "kourels")) || {}).dieuwrigne) || {};
    for (const ch of await stock.lireCollection("chants")) {
      const info = await infoChantComplet(ch.id);
      if (info && info.date >= aujourdhui() && (c.admin || dw[kourelDecideur(info)] === membre)) n += (ch.data.items || []).filter((x) => x.statut === "propose").length;
    }
  }
  return n;
}
/* Tari demandé dans une séance : on attend 90 secondes que le Conservatoire ait fini de choisir (mode, membres, khassida),
   puis on prévient les nouveaux concernés, une seule fois par séance. */
const tarisEnAttente = new Map();
function concernesTari(s) {
  return new Set(s ? (s.participants || []).filter((m) => tariConcerneServeur(s, m) && etatTariServeur(s, m) !== "maitrise") : []);
}
function planifierTari(sid, avant) {
  const p = tarisEnAttente.get(sid);
  if (p) clearTimeout(p.minuteur);
  const debut = p ? p.avant : concernesTari(avant);
  tarisEnAttente.set(sid, { avant: debut, minuteur: setTimeout(() => annoncerTari(sid, debut).catch((e) => console.error(e)), Number(process.env.DELAI_NOTIF_TARI || 90000)) });
}
async function annoncerTari(sid, avant) {
  tarisEnAttente.delete(sid);
  const s = await stock.lireDoc("seances", sid);
  if (!s) return;
  const deja = ((await stock.lireDoc("_notifsTaris", sid)) || {}).membres || {};
  const membres = new Map((await stock.lireCollection("membres")).map((d) => [d.id, d.data]));
  const nouveaux = [...concernesTari(s)].filter((m) => !avant.has(m) && !deja[m] && actif(membres.get(m)));
  if (!nouveaux.length) return;
  const td = s.tariDetail || {}, kh = td.khassida && nomValide(td.khassida) ? await stock.lireDoc("khassidas", td.khassida) : null;
  const plage = td.tout ? "khassida entier" : td.de ? (td.a && Number(td.a) !== Number(td.de) ? "beuyites " + td.de + " à " + td.a : "beuyite " + td.de) : "";
  await stock.ecrireDoc("_notifsTaris", sid, { membres: Object.assign({}, deja, Object.fromEntries(nouveaux.map((m) => [m, Date.now()]))) });
  await notifs.notifier(nouveaux, { titre: "🎙️ Tari à enregistrer", texte: [kh ? kh.titre : "", plage, td.consigne].filter(Boolean).join(" · ") || "Le Conservatoire vous demande un Tari.", url: "/#tari/" + encodeURIComponent(sid) });
}

const clients = new Set();
function prevenir(collection) {
  if (collection === "prevenances" || collection === "programmes") { recapVeille = null; recapVersion++; }
  const msg = "data: " + JSON.stringify({ collection }) + "\n\n";
  for (const c of clients) c.res.write(msg);
}

function lireCorps(req) {
  return new Promise((ok, ko) => {
    let s = "";
    req.on("data", (c) => { s += c; if (s.length > 5e6) { ko(new Error("trop gros")); req.destroy(); } });
    req.on("end", () => { try { ok(s ? JSON.parse(s) : {}); } catch (e) { ko(e); } });
  });
}
function json(res, code, obj, entetes) {
  const corps = Buffer.from(JSON.stringify(obj));
  const h = Object.assign({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }, entetes || {});
  const enc = corps.length > 2048 ? encodageAccepte(res.req) : "";
  if (enc) { h["Content-Encoding"] = enc; h.Vary = "Accept-Encoding"; res.writeHead(code, h); return res.end(enc === "br" ? zlib.brotliCompressSync(corps, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } }) : zlib.gzipSync(corps, { level: 6 })); }
  res.writeHead(code, h);
  res.end(corps);
}
/* Lenteur ressentie (16-18 décembre 2026) : le serveur et Neon répondent en 10 ms, mais la page de l'appli (près de 800 Ko) partait
   sans compression ni cache à chaque ouverture. Les textes (page, scripts, styles, données) partent maintenant compressés
   (brotli, sinon gzip), et la page porte une empreinte (ETag) : le téléphone la garde et ne la retélécharge que si elle a changé. */
function encodageAccepte(req) {
  const a = (req && req.headers["accept-encoding"]) || "";
  return /\bbr\b/.test(a) ? "br" : /\bgzip\b/.test(a) ? "gzip" : "";
}
const textesCompresses = new Map(); // clé -> { etag, brut, br, gzip }
function envoyerTexte(req, res, cle, fabriquer, type, cache) {
  let t = textesCompresses.get(cle);
  if (!t) {
    const brut = Buffer.from(fabriquer());
    t = { etag: '"' + crypto.createHash("sha1").update(brut).digest("base64url").slice(0, 20) + '"', brut };
    for (const k of textesCompresses.keys()) if (k.split("|")[0] === cle.split("|")[0]) textesCompresses.delete(k);
    textesCompresses.set(cle, t);
  }
  const h = { "Content-Type": type, "Cache-Control": cache, ETag: t.etag, Vary: "Accept-Encoding" };
  if (req.headers["if-none-match"] === t.etag) { res.writeHead(304, h); return res.end(); }
  const enc = encodageAccepte(req);
  if (enc && !t[enc]) t[enc] = enc === "br" ? zlib.brotliCompressSync(t.brut, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9 } }) : zlib.gzipSync(t.brut, { level: 9 });
  if (enc) h["Content-Encoding"] = enc;
  const corps = enc ? t[enc] : t.brut;
  h["Content-Length"] = corps.length;
  res.writeHead(200, h);
  res.end(req.method === "HEAD" ? undefined : corps);
}
const TYPES_TEXTE = /^(text\/|application\/(javascript|json|manifest\+json|xml)|image\/svg)/;
function lireCookie(req, nom) {
  const m = new RegExp("(?:^|;\\s*)" + nom + "=([^;]+)").exec(req.headers.cookie || "");
  return m ? decodeURIComponent(m[1]) : "";
}
function estHttps(req) { return PUBLIC_URL.startsWith("https://") || req.headers["x-forwarded-proto"] === "https"; }
function cookieSession(req, jeton, maxAge) {
  return COOKIE + "=" + (jeton ? encodeURIComponent(jeton) : "") + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" + maxAge + (estHttps(req) ? "; Secure" : "");
}
function adresse(req) { return PUBLIC_URL || ((estHttps(req) ? "https://" : "http://") + (req.headers.host || "localhost:" + PORT)); }

/* Limite des essais de connexion : 8 échecs par quart d'heure et par adresse. */
const echecs = new Map();
function ipDe(req) { return String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "?").split(",")[0].trim(); }
function tropDEchecs(req) {
  const e = echecs.get(ipDe(req));
  if (e && Date.now() - e.t > 15 * 60000) { echecs.delete(ipDe(req)); return false; }
  return !!e && e.n >= 8;
}
function noterEchec(req) {
  const ip = ipDe(req), e = echecs.get(ip) || { n: 0, t: Date.now() };
  e.n++; echecs.set(ip, e);
}
/* Anonymat total des idées : un ancien envoi anonyme qui portait encore un nom le perd (une seule fois, au démarrage). */
for (const d of await stock.lireCollection("_idees").catch(() => [])) {
  if (d.data.anonyme && d.data.auteur) { const { auteur, ...reste } = d.data; await stock.ecrireDoc("_idees", d.id, reste); }
}
/* Boîte à idées et support : 15 envois par heure et par membre. */
const envois = new Map();
function tropDenvois(membre) {
  const e = envois.get(membre);
  if (!e || Date.now() - e.t > 3600000) { envois.set(membre, { n: 1, t: Date.now() }); return false; }
  return ++e.n > 15;
}
/* Limite des demandes d'inscription : 10 par heure et par adresse. */
const inscriptions = new Map();
function tropDInscriptions(req) {
  const ip = ipDe(req), e = inscriptions.get(ip);
  if (!e || Date.now() - e.t > 3600000) { inscriptions.set(ip, { n: 1, t: Date.now() }); return false; }
  e.n++; return e.n > 10;
}
const chiffres = (t) => String(t || "").replace(/\D/g, "");
const lienInscription = (req, code) => adresse(req) + "/inscription?c=" + encodeURIComponent(code);

/* ---------- Taris enregistrés sur la plateforme ----------
   taris/{séance~membre} = { seance, membre, date, type, envois: [{ id, fichier, mime, taille, duree, le,
     khassida, titre, de, a, tout, consigne,              ← ce qui était demandé au moment de l'envoi
     prise: { par, nom, le } | null,                       ← membre du Conservatoire qui l'écoute (les autres voient « pris par … »)
     verdict: null | "maitrise" | "retravailler", mot, par, parNom, corrigeLe }] }
   Le membre envoie ; un envoi pas encore écouté peut être remplacé. Le Conservatoire « prend » le dernier envoi,
   l'écoute et répond : la réponse met à jour l'état du Tari de la séance (tariEtat), comme les boutons de la séance. */
const DISPOSITION_PHOTO = { general: ["S Lamine Dieng", "S Moustapha Diop", "S Mohamed C", "S Mountakha", "S Yacoub", "S Saliou Diop", "S Top", "S Xaadim S",
  "S Issakha", "S Lahad fall", "S Mamadou lamine", "S Boucar", "S Cheikh bane", "S Bachir", "S Mouhamed S"] };
const PRISE_MS = 45 * 60000;          // une prise oubliée se libère seule après 45 minutes
const MAX_AUDIO = 40 * 1024 * 1024;   // 40 Mo par envoi
const TYPES_AUDIO = { webm: "audio/webm", m4a: "audio/mp4", ogg: "audio/ogg", mp3: "audio/mpeg", wav: "audio/wav", aac: "audio/aac" };
// Nom d'un fichier audio : <membre>--<32 caractères aléatoires>.<format> (le membre se lit dans le nom : contrôle d'accès simple).
const FICHIER_AUDIO = /^(.+)--[0-9a-f]{32}\.(webm|m4a|ogg|mp3|wav|aac)$/;
function tariConcerneServeur(s, id) {
  const t = s.tari || "aucun";
  if (t === "aucun" || !(s.participants || []).includes(id)) return false;
  if (t === "tous" || (s.tariIndividuel || {})[id]) return true;
  if (t === "choisis") return !!(s.tariChoisis || {})[id];
  return ((s.statuts || {})[id] || "P") === "A";
}
const etatTariServeur = (s, id) => (s.tariEtat || {})[id] || ((s.tariRecu || {})[id] ? "maitrise" : "attendu");
const priseActive = (e) => !!(e && e.prise && Date.now() - e.prise.le < PRISE_MS);
// Format reconnu d'après les premiers octets (jamais d'après ce que le navigateur annonce).
function formatAudio(b) {
  if (b.length < 12) return null;
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return "webm";
  if (b.toString("latin1", 4, 8) === "ftyp") return "m4a";
  if (b.toString("latin1", 0, 4) === "OggS") return "ogg";
  if (b.toString("latin1", 0, 5) === "#!AMR") return "amr";   // vieux enregistreurs Android : converti en m4a, sinon refusé
  if (b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WAVE") return "wav";
  if (b.toString("latin1", 0, 3) === "ID3") return "mp3";
  if (b[0] === 0xff && (b[1] & 0xe0) === 0xe0) return (b[1] & 0x06) === 0 ? "aac" : "mp3";
  return null;
}
/* Réception d'un fichier envoyé tel quel (sans JSON), avec une taille maximale. */
function recevoirFichier(req, cible, max) {
  return new Promise((ok, ko) => {
    let taille = 0, tete = Buffer.alloc(0), fini = false;
    const out = fs.createWriteStream(cible);
    const echec = (code) => {
      if (fini) return;
      fini = true; req.unpipe(out); out.destroy();
      fsp.rm(cible, { force: true }).finally(() => ko(Object.assign(new Error(code), { code })));
    };
    req.on("data", (c) => {
      taille += c.length;
      if (tete.length < 16) tete = Buffer.concat([tete, c.subarray(0, 16 - tete.length)]);
      if (taille > max) { echec("trop_gros"); req.destroy(); }
    });
    req.on("aborted", () => echec("interrompu"));
    req.on("error", () => echec("interrompu"));
    out.on("error", () => echec("disque"));
    out.on("finish", () => { if (!fini) { fini = true; ok({ taille, tete }); } });
    req.pipe(out);
  });
}
/* debit : 96k pour les Taris, 48k pour les audios des répétitions ; maxSecondes : durée gardée au plus (0 = tout). */
function convertirEnM4a(source, cible, debit = "96k", maxSecondes = 0) {
  return new Promise((ok) => {
    const args = ["-hide_banner", "-loglevel", "error", "-y", "-i", source, "-vn", "-ac", "1", "-c:a", "aac", "-b:a", debit];
    if (maxSecondes) args.push("-t", String(maxSecondes));
    args.push("-movflags", "+faststart", cible);
    const p = spawn(FFMPEG, args, { stdio: "ignore" });
    const minuteur = setTimeout(() => p.kill("SIGKILL"), maxSecondes ? 600000 : 120000);
    p.on("error", () => { clearTimeout(minuteur); ok(false); });
    p.on("exit", (c) => { clearTimeout(minuteur); ok(c === 0); });
  });
}
/* Reçoit un audio (corps de la requête), vérifie son format, le convertit en m4a si ffmpeg est là.
   prefixe = le membre à qui il appartient (il pourra l'écouter). Renvoie { fichier, taille } ou { erreur, code, message }. */
async function enregistrerAudio(req, prefixe) {
  if (Number(req.headers["content-length"] || 0) > MAX_AUDIO) return { erreur: 413, code: "trop_gros", message: "Fichier trop lourd : 40 Mo au plus." };
  const tmp = path.join(AUDIOS, ".recu-" + crypto.randomBytes(8).toString("hex"));
  let recu;
  try { recu = await recevoirFichier(req, tmp, MAX_AUDIO); }
  catch (e) { return { erreur: e.code === "trop_gros" ? 413 : 400, code: e.code, message: e.code === "trop_gros" ? "Fichier trop lourd : 40 Mo au plus." : "L’envoi a été interrompu. Réessayez.", coupe: true }; }
  const fmt = formatAudio(recu.tete);
  if (recu.taille < 1000 || !fmt) {
    await fsp.rm(tmp, { force: true });
    return { erreur: 415, code: "format", message: recu.taille < 1000 ? "L’enregistrement est vide : recommencez." : "Ce fichier n’est pas un audio reconnu (m4a, mp3, ogg, wav, 3gp ou amr)." };
  }
  const base = prefixe + "--" + crypto.randomBytes(16).toString("hex");
  let fichier = base + "." + fmt, taille = recu.taille;
  if (ffmpegDispo && await convertirEnM4a(tmp, path.join(AUDIOS, base + ".m4a"))) {
    fichier = base + ".m4a";
    taille = (await fsp.stat(path.join(AUDIOS, fichier))).size;
    await fsp.rm(tmp, { force: true });
  } else {
    if (ffmpegDispo) await fsp.rm(path.join(AUDIOS, base + ".m4a"), { force: true });
    // AMR : aucun navigateur ne sait le lire ; sans conversion possible, on le refuse.
    if (fmt === "amr") { await fsp.rm(tmp, { force: true }); return { erreur: 415, code: "format", message: "Ce format d’enregistrement (AMR) n’a pas pu être converti : enregistrez directement sur la plateforme." }; }
    await fsp.rename(tmp, path.join(AUDIOS, fichier));
  }
  return { fichier, taille };
}
const dureeDe = (req) => Math.max(0, Math.min(3600, Math.round(10 * (Number(new URL(req.url, "http://x").searchParams.get("duree")) || 0)) / 10));

/* ----- Audios des répétitions (collection audiosSeances, fichiers dans AUDIOS/seances/<id>.m4a) -----
   Le Conservatoire et l'admin en ajoutent dans une séance (enregistrés sur place ou envoyés : Dictaphone, audio WhatsApp).
   Compressés en mono 48 kb/s (assez pour la voix et le chant : environ 22 Mo par heure), 30 minutes au plus par audio.
   Gardés 1 an après la répétition puis effacés automatiquement, sauf ceux épinglés (choix de l'utilisateur, 26 novembre 2026). */
const MAX_AUDIO_SEANCE = 100 * 1024 * 1024;
const DUREE_MAX_SEANCE = 30 * 60;
const ID_AUDIO_SEANCE = /^[0-9a-f]{32}$/;
const NOMS_SEANCES = { k1: "Kourel 1", k2: "Kourel 2", rg: "Répétition générale" };
async function enregistrerAudioSeance(req, id) {
  const tropGros = { erreur: 413, code: "trop_gros", message: "Fichier trop lourd : 100 Mo au plus." };
  if (Number(req.headers["content-length"] || 0) > MAX_AUDIO_SEANCE) return tropGros;
  const tmp = path.join(AUDIOS_SEANCES, ".recu-" + id), cible = path.join(AUDIOS_SEANCES, id + ".m4a");
  let recu;
  try { recu = await recevoirFichier(req, tmp, MAX_AUDIO_SEANCE); }
  catch (e) { return e.code === "trop_gros" ? { ...tropGros, coupe: true } : { erreur: 400, code: e.code, message: "L’envoi a été interrompu. Réessayez.", coupe: true }; }
  const fmt = formatAudio(recu.tete);
  if (recu.taille < 1000 || !fmt) {
    await fsp.rm(tmp, { force: true });
    return { erreur: 415, code: "format", message: recu.taille < 1000 ? "L’enregistrement est vide : recommencez." : "Ce fichier n’est pas un audio reconnu (m4a, mp3, ogg, wav, 3gp ou amr)." };
  }
  if (ffmpegDispo && await convertirEnM4a(tmp, cible, "48k", DUREE_MAX_SEANCE)) {
    await fsp.rm(tmp, { force: true });
    return { fichier: id + ".m4a", taille: (await fsp.stat(cible)).size };
  }
  if (ffmpegDispo) await fsp.rm(cible, { force: true });
  if (fmt === "amr") { await fsp.rm(tmp, { force: true }); return { erreur: 415, code: "format", message: "Ce format d’enregistrement (AMR) n’a pas pu être converti : enregistrez directement sur la plateforme." }; }
  await fsp.rename(tmp, path.join(AUDIOS_SEANCES, id + "." + fmt));
  return { fichier: id + "." + fmt, taille: recu.taille };
}
/* Qui écoute les audios d'une séance : le Conservatoire, l'admin et la Discipline ; un membre, ceux des répétitions
   de son kourel (répétition générale : les deux kourels) ou d'une séance où il était. */
async function audiosSeancesVisibles(sess, docs) {
  if (peut(sess, "suivi") || sess.discipline) return docs;
  const m = (await stock.lireDoc("membres", sess.membre)) || {};
  const seances = new Map((await stock.lireCollection("seances")).map((x) => [x.id, x.data]));
  return docs.filter((d) => {
    const s = seances.get(d.data.seance);
    if (s && (s.participants || []).includes(sess.membre)) return true;
    return d.data.type === "rg" ? !!(m.k1 || m.k2) : !!m[d.data.type];
  });
}
const dateIso = (d) => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
/* Date avant laquelle un audio a plus d'un an (decalage en jours : 30 = ceux qui seront effacés dans les 30 jours). */
function limiteConservation(decalage = 0) { const d = new Date(); d.setDate(d.getDate() + decalage); d.setFullYear(d.getFullYear() - 1); return dateIso(d); }
async function supprimerAudioSeance(id, data) {
  if (data && /^[0-9a-f]{32}\.\w+$/.test(data.fichier || "")) await fsp.rm(path.join(AUDIOS_SEANCES, data.fichier), { force: true });
  await stock.supprimerDoc("audiosSeances", id);
  // Ses commentaires partent avec lui.
  for (const c of await stock.lireCollection("commentairesAudios")) if (c.data.audio === id) await stock.supprimerDoc("commentairesAudios", c.id);
}
async function nettoyerAudiosSeances() {
  const limite = limiteConservation(0);
  let n = 0;
  for (const d of await stock.lireCollection("audiosSeances")) {
    if (d.data.epingle || !d.data.date || d.data.date >= limite) continue;
    await supprimerAudioSeance(d.id, d.data); n++;
  }
  // Commentaires sur l'ensemble d'une séance de plus d'un an (ceux d'un audio partent avec lui).
  for (const c of await stock.lireCollection("commentairesAudios")) if (!c.data.audio && String(c.data.seance || "").slice(0, 10) < limite) { await stock.supprimerDoc("commentairesAudios", c.id); prevenir("commentairesAudios"); }
  if (n) { prevenir("audiosSeances"); prevenir("commentairesAudios"); console.log(n + " audio(s) de répétition de plus d’un an effacé(s)."); }
}
setTimeout(() => nettoyerAudiosSeances().catch((e) => console.error(e)), 30000);
setInterval(() => nettoyerAudiosSeances().catch((e) => console.error(e)), 6 * 3600000);
/* Chaque audio porte le nom de son khassida et son ère (demande de l'utilisateur), plus une précision facultative (titre). */
const libelleAudio = (d) => (d.khTitre || d.titre || "Audio") + (d.khTitre && d.titre ? ", " + d.titre : "") + (d.ere ? " (ère " + d.ere + ")" : "");
/* Nom lisible d'un audio (téléchargement, zip, WhatsApp) : « 2026-11-20 Kourel 2 - Zallat, beuyites 1 à 4 (ère Serigne Cissé) ». */
const nomAudioSeance = (d) => (d.date + " " + (NOMS_SEANCES[d.type] || "") + " - " + libelleAudio(d)).replace(/[\/\\:*?"<>|\r\n]+/g, "-").replace(/\s+/g, " ").trim();
/* Nouvel audio : tous ceux qui peuvent l'écouter sont prévenus (demande de l'utilisateur), sauf celui qui l'a ajouté.
   Plusieurs audios ajoutés à la suite dans une même séance partent en une seule notification, 90 secondes après le dernier. */
const audiosAAnnoncer = new Map();
function annoncerAudioSeance(sid, id) {
  const e = audiosAAnnoncer.get(sid) || { ids: new Set(), minuteur: null };
  e.ids.add(id);
  clearTimeout(e.minuteur);
  e.minuteur = setTimeout(() => { audiosAAnnoncer.delete(sid); envoyerAnnonceAudios(sid, [...e.ids]).catch((er) => console.error(er)); }, Number(process.env.DELAI_NOTIF_AUDIO || 90000));
  audiosAAnnoncer.set(sid, e);
}
async function envoyerAnnonceAudios(sid, ids) {
  const docs = (await Promise.all(ids.map((id) => stock.lireDoc("audiosSeances", id)))).filter(Boolean);
  if (!docs.length) return;
  const s = (await stock.lireDoc("seances", sid)) || {}, t = docs[0].type;
  const membres = new Map((await stock.lireCollection("membres")).map((d) => [d.id, d.data]));
  const auteurs = new Set(docs.map((d) => d.par)), dest = [];
  for (const c of await stock.lireCollection("_comptes")) {
    const m = membres.get(c.id);
    if (!m || !actif(m) || (auteurs.size === 1 && auteurs.has(c.id))) continue;
    if (c.data.admin || c.data.conservatoire || c.data.discipline || (s.participants || []).includes(c.id) || (t === "rg" ? (m.k1 || m.k2) : m[t])) dest.push(c.id);
  }
  const jour = new Date(docs[0].date + "T12:00:00").toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" });
  await notifs.notifier(dest, {
    titre: docs.length === 1 ? "🎧 Nouvel audio de la répétition" : "🎧 " + docs.length + " nouveaux audios de la répétition",
    texte: ((NOMS_SEANCES[t] || "Répétition") + " du " + jour + " : " + docs.map(libelleAudio).join(" · ")).slice(0, 180),
    url: "/#audios"
  });
}
const dispo = (nom) => "attachment; filename=\"" + nom.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "") + "\"; filename*=UTF-8''" + encodeURIComponent(nom);
/* Place prise par un dossier (fichiers seulement, sans les envois en cours). */
async function tailleDossier(dir) {
  let octets = 0, fichiers = 0;
  for (const f of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (!f.isFile() || f.name.startsWith(".")) continue;
    try { octets += (await fsp.stat(path.join(dir, f.name))).size; fichiers++; } catch { /* effacé entre-temps */ }
  }
  return { octets, fichiers };
}
/* Zip sans compression (les m4a le sont déjà), écrit au fil de l'eau : ni fichier temporaire, ni mémoire. */
const TABLE_CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf, crc = 0) {
  if (typeof zlib.crc32 === "function") return zlib.crc32(buf, crc);
  let c = (crc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i++) c = TABLE_CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
async function envoyerZip(res, nomZip, fichiers) {
  res.writeHead(200, { "Content-Type": "application/zip", "Content-Disposition": dispo(nomZip), "Cache-Control": "no-store" });
  const maintenant = new Date();
  const heure = (maintenant.getHours() << 11) | (maintenant.getMinutes() << 5) | Math.floor(maintenant.getSeconds() / 2);
  const jour = ((maintenant.getFullYear() - 1980) << 9) | ((maintenant.getMonth() + 1) << 5) | maintenant.getDate();
  let position = 0;
  const ecrire = (b) => new Promise((ok, ko) => {
    if (res.destroyed) return ko(new Error("ferme"));
    position += b.length;
    if (res.write(b)) return ok();
    const suite = () => { res.off("drain", suite); res.off("close", suite); res.destroyed ? ko(new Error("ferme")) : ok(); };
    res.on("drain", suite); res.on("close", suite);
  });
  const central = [];
  try {
    for (const f of fichiers) {
      const nom = Buffer.from(f.nom, "utf8"), debut = position;
      const entete = Buffer.alloc(30);
      entete.writeUInt32LE(0x04034b50, 0); entete.writeUInt16LE(20, 4); entete.writeUInt16LE(0x0808, 6);   // descripteur après les données + noms en UTF-8
      entete.writeUInt16LE(0, 8); entete.writeUInt16LE(heure, 10); entete.writeUInt16LE(jour, 12); entete.writeUInt16LE(nom.length, 26);
      await ecrire(entete); await ecrire(nom);
      let crc = 0, taille = 0;
      for await (const morceau of fs.createReadStream(f.chemin)) { crc = crc32(morceau, crc); taille += morceau.length; await ecrire(morceau); }
      const desc = Buffer.alloc(16);
      desc.writeUInt32LE(0x08074b50, 0); desc.writeUInt32LE(crc >>> 0, 4); desc.writeUInt32LE(taille, 8); desc.writeUInt32LE(taille, 12);
      await ecrire(desc);
      central.push({ nom, crc, taille, debut });
    }
    const debutCentral = position;
    for (const c of central) {
      const e = Buffer.alloc(46);
      e.writeUInt32LE(0x02014b50, 0); e.writeUInt16LE(20, 4); e.writeUInt16LE(20, 6); e.writeUInt16LE(0x0808, 8); e.writeUInt16LE(0, 10);
      e.writeUInt16LE(heure, 12); e.writeUInt16LE(jour, 14); e.writeUInt32LE(c.crc >>> 0, 16); e.writeUInt32LE(c.taille, 20); e.writeUInt32LE(c.taille, 24);
      e.writeUInt16LE(c.nom.length, 28); e.writeUInt32LE(c.debut, 42);
      await ecrire(e); await ecrire(c.nom);
    }
    const fin = Buffer.alloc(22);
    fin.writeUInt32LE(0x06054b50, 0); fin.writeUInt16LE(central.length, 8); fin.writeUInt16LE(central.length, 10);
    fin.writeUInt32LE(position - debutCentral, 12); fin.writeUInt32LE(debutCentral, 16);
    await ecrire(fin);
    res.end();
  } catch { if (!res.destroyed) res.destroy(); }
}
/* Un seul traitement à la fois par dossier de Tari (deux membres du Conservatoire qui le prennent en même temps). */
const verrous = new Map();
function sousVerrou(cle, fn) {
  const suite = (verrous.get(cle) || Promise.resolve()).then(() => fn());
  const fin = suite.catch(() => {});
  verrous.set(cle, fin);
  fin.then(() => { if (verrous.get(cle) === fin) verrous.delete(cle); });
  return suite;
}
/* 30 envois d'audio par heure et par membre. */
const envoisAudio = new Map();
function tropDAudios(membre) {
  const e = envoisAudio.get(membre);
  if (!e || Date.now() - e.t > 3600000) { envoisAudio.set(membre, { n: 1, t: Date.now() }); return false; }
  return ++e.n > 30;
}
/* Envoi d'un fichier du disque, avec la lecture par morceaux (Range) : indispensable pour avancer dans un audio. */
async function envoyerFichier(req, res, cible, type, cache) {
  let st;
  try { st = await fsp.stat(cible); } catch { res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }); return res.end("Introuvable"); }
  const range = req.headers.range && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
  if (range) {
    let debut = range[1] === "" ? st.size - Number(range[2]) : Number(range[1]);
    let fin = range[1] !== "" && range[2] !== "" ? Number(range[2]) : st.size - 1;
    if (isNaN(debut) || debut < 0 || debut >= st.size || fin < debut) { res.writeHead(416, { "Content-Range": "bytes */" + st.size }); return res.end(); }
    fin = Math.min(fin, st.size - 1);
    res.writeHead(206, { "Content-Type": type, "Accept-Ranges": "bytes", "Content-Range": `bytes ${debut}-${fin}/${st.size}`, "Content-Length": fin - debut + 1, "Cache-Control": cache });
    return fs.createReadStream(cible, { start: debut, end: fin }).pipe(res);
  }
  res.writeHead(200, { "Content-Type": type, "Accept-Ranges": "bytes", "Content-Length": st.size, "Cache-Control": cache });
  fs.createReadStream(cible).pipe(res);
}

/* Ce qu'un membre (non administrateur) peut voir. */
function filtrerPourMembre(col, docs, moi, discipline, mesSeances) {
  if (col === "membres") return docs.map((d) => ({ id: d.id, data: { nom: d.data.nom, k1: d.data.k1, k2: d.data.k2, statut: d.data.statut, actif: d.data.actif, depuis: d.data.depuis } }));
  if (col === "evaluations") return docs.filter((d) => d.id === moi);
  // « Je préviens » (retard, absence) : chacun ne voit que les siens ; la Discipline voit tout (comme le Conservatoire et l'admin).
  if (col === "prevenances") return discipline ? docs : docs.filter((d) => d.data.membre === moi);
  if (col === "seances") return docs.map((d) => {
    const s = { ...d.data };
    if (s.prevenus) { const p = {}; for (const k of Object.keys(s.prevenus)) p[k] = s.prevenus[k] ? (k === moi ? s.prevenus[k] : { motif: "", note: "" }) : s.prevenus[k]; s.prevenus = p; }
    if (s.discipline && !discipline) s.discipline = s.discipline[moi] ? { [moi]: s.discipline[moi] } : {};
    if (s.retardsPrevenus && !discipline) s.retardsPrevenus = s.retardsPrevenus[moi] ? { [moi]: s.retardsPrevenus[moi] } : {};
    return { id: d.id, data: s };
  });
  // Programme de chant : un membre ne voit que ce qui est publié (demande de l'utilisateur, 16 décembre 2026 : tant que le
  // Conservatoire prépare, seul le Conservatoire voit le programme), plus ses propres propositions ; jamais le nom de qui a proposé.
  if (col === "chants") return docs.map((d) => {
    const nette = (x) => ({ id: x.id, khassida: x.khassida, titre: x.titre, ere: x.ere, statut: x.statut, propose: x.par === moi && !!x.propose,
      parNom: x.par === moi ? x.parNom : undefined, par: x.par === moi ? x.par : undefined });
    const publies = chantsPublies(d.data).map((x) => nette({ ...x, statut: "retenu" }));
    const miennes = (d.data.items || []).filter((x) => x.statut === "propose" && x.par === moi).map(nette);
    return { id: d.id, data: { items: publies.concat(miennes) } };
  });
  // Taris enregistrés : chacun ne voit que les siens. La commission de discipline voit la liste de tous (qui a envoyé,
  // quoi, la réponse « maîtrisé / à retravailler »), sans les audios ni le mot du correcteur : elle n'écoute pas (choix de l'utilisateur).
  if (col === "taris") {
    // Membre : ses Taris en entier ; ceux des autres membres de ses séances (son kourel) réduits à « a envoyé » et
    // à la réponse (maîtrisé / à retravailler), pour motiver chacun à envoyer le sien (choix de l'utilisateur, 25 novembre 2026).
    // Jamais l'audio, le mot ni le vocal du correcteur des autres.
    if (!discipline) return docs.filter((d) => d.data.membre === moi || (mesSeances && mesSeances.has(d.data.seance)))
      .map((d) => d.data.membre === moi ? d : { id: d.id, data: { seance: d.data.seance, membre: d.data.membre, date: d.data.date, type: d.data.type,
        envois: (d.data.envois || []).map((e) => ({ id: e.id, le: e.le, verdict: e.verdict, corrigeLe: e.corrigeLe })) } });
    // Taris libres : seulement le membre et le Conservatoire (ce n'est pas une obligation : la Discipline ne les voit pas).
    return docs.filter((d) => !d.data.libre || d.data.membre === moi).map((d) => d.data.membre === moi ? d : { id: d.id, data: { ...d.data, envois: (d.data.envois || []).map((e) => ({
      id: e.id, le: e.le, duree: e.duree, khassida: e.khassida, titre: e.titre, de: e.de, a: e.a, tout: e.tout,
      prise: e.prise, verdict: e.verdict, par: e.par, parNom: e.parNom, corrigeLe: e.corrigeLe })) } });
  }
  return docs;
}

/* Programme publié aux membres. Un programme d'avant cette règle (sans champ « publie ») reste visible tel quel ;
   ensuite, publie = null (brouillon, jamais publié) ou { items, le, par } (la dernière version publiée). */
function chantsPublies(d) {
  if (!d) return [];
  if (!("publie" in d)) return (d.items || []).filter((x) => x.statut === "retenu");
  return d.publie && d.publie.items ? d.publie.items : [];
}
/* Programme publié (demande de l'utilisateur, 16 décembre 2026 : « si je clique sur Publier, les membres doivent recevoir la
   notification ») : les membres actifs des kourels concernés, sauf celui qui publie, avec les premiers khassidas. */
async function annoncerProgramme(cle, info, items, auteur, maj) {
  const membres = new Map((await stock.lireCollection("membres")).map((d) => [d.id, d.data]));
  const dest = (await stock.lireCollection("_comptes")).map((c) => c.id)
    .filter((cid) => cid !== auteur && actif(membres.get(cid)) && info.kourels.some((k) => membres.get(cid)[k]));
  if (!dest.length) return;
  const jour = new Date(info.date + "T12:00:00").toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" });
  const quoi = info.sorte === "ev" ? info.titre : info.sorte === "rep" ? (info.k === "rg" ? "Répétition générale" : "Répétition du " + (info.k === "k2" ? "Kourel 2" : "Kourel 1")) + " · " + jour
    : "Dahira du " + jour + (info.k === "general" ? " · Kourel général" : " · " + (info.k === "k2" ? "Kourel 2" : "Kourel 1"));
  const liste = items.slice(0, 4).map((x) => x.titre).join(", ") + (items.length > 4 ? "…" : "");
  await notifs.notifier(dest, { titre: maj ? "🎶 Programme mis à jour" : "🎶 Programme publié", texte: (quoi + " : " + liste).slice(0, 180),
    url: info.sorte === "rep" ? "/#seances" : info.sorte === "ev" ? "/#evenements/" + encodeURIComponent(cle.slice(3)) : "/#dahira" });
}
/* Programme de chant : kourels concernés par une clé, et qui décide. */
function infoChant(cle) {
  const m = /^(rep|dz)-(\d{4}-\d{2}-\d{2})-(k1|k2|rg|general)$/.exec(cle);
  return m ? { sorte: m[1], date: m[2], k: m[3], kourels: m[3] === "k1" ? ["k1"] : m[3] === "k2" ? ["k2"] : ["k1", "k2"] } : null;
}
/* Programme du jour d'un événement (demande de l'utilisateur, 16 décembre 2026 : « qu'en est-il du jour J, le programme qu'on va
   dérouler ? »). Clé ev-<id de l'événement> : une seule liste, pour tout le kourel, décidée comme le Kourel général (le dieuwrigne du
   Kourel 1 et l'admin). Sa date est le dernier jour de l'événement (on peut encore y toucher pendant un événement de plusieurs jours).
   Leur collection s'appelle « evenementsDahira » (et non « evenements » : /api/evenements est le flux des mises à jour en direct). */
async function infoChantComplet(cle) {
  const i = infoChant(cle);
  if (i) return i;
  const m = /^ev-(.+)$/.exec(cle || "");
  const e = m && nomValide(m[1]) ? await stock.lireDoc("evenementsDahira", m[1]) : null;
  return e && e.date ? { sorte: "ev", date: e.fin && e.fin > e.date ? e.fin : e.date, k: "general", kourels: ["k1", "k2"], titre: e.titre } : null;
}
/* Sanctions (tenue, coiffure) : la commission de discipline, le dieuwrigne du kourel de la séance et l'admin.
   Le Conservatoire seul ne sanctionne pas (choix de l'utilisateur, 24 novembre 2026), sauf s'il a aussi la casquette Discipline. */
async function peutSanctionner(sess, s) {
  if (sess.admin || sess.discipline) return true;
  const d = (((await stock.lireDoc("reglages", "kourels")) || {}).dieuwrigne) || {};
  return !!s && d[s.type === "k2" ? "k2" : "k1"] === sess.membre;
}
/* Sanction notée : le membre est prévenu une minute après (le temps de corriger une erreur de toucher). */
const sanctionsEnAttente = new Map();
function planifierSanctions(sid, avant, apres) {
  const a = (avant && avant.discipline) || {}, b = (apres && apres.discipline) || {};
  for (const mid of Object.keys(b)) for (const type of ["tenue", "coiffure"]) {
    if (!(b[mid] || {})[type] || ((a[mid] || {})[type])) continue;
    const cle = sid + "~" + mid + "~" + type;
    clearTimeout(sanctionsEnAttente.get(cle));
    sanctionsEnAttente.set(cle, setTimeout(() => annoncerSanction(sid, mid, type).catch((e) => console.error(e)), Number(process.env.DELAI_NOTIF_SANCTION || 60000)));
  }
}
async function annoncerSanction(sid, mid, type) {
  sanctionsEnAttente.delete(sid + "~" + mid + "~" + type);
  const s = await stock.lireDoc("seances", sid);
  if (!s || !(((s.discipline || {})[mid] || {})[type])) return;
  let texte = "Coiffure non conforme : vous ne participez pas à cette séance.";
  if (type === "tenue") {
    const mois = s.date.slice(0, 7);
    const rang = (await stock.lireCollection("seances")).filter((x) => x.data.date.slice(0, 7) === mois && (x.data.date < s.date || (x.data.date === s.date && x.data.type <= s.type)) && (((x.data.discipline || {})[mid] || {}).tenue)).length;
    texte = rang >= 2 ? "Tenue non conforme, deuxième fois ce mois-ci : vous ne participez pas à cette séance." : "Avertissement : tenue non conforme. Une deuxième fois ce mois-ci écarte de la séance.";
  }
  const jour = new Date(s.date + "T12:00:00").toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" });
  await notifs.notifier([mid], { titre: "Commission de discipline", texte: texte + " (répétition du " + jour + ")", url: "/#moi/suivi" });
}
/* Qui décide : le dieuwrigne du kourel ; pour la répétition générale et le Kourel général, celui du Kourel 1. */
const kourelDecideur = (info) => (info.k === "k2" ? "k2" : "k1");
async function decideChant(sess, info) {
  if (sess.admin) return true;
  const d = (((await stock.lireDoc("reglages", "kourels")) || {}).dieuwrigne) || {};
  return d[kourelDecideur(info)] === sess.membre;
}

/* Répétitions à venir (programmes/AAAA-MM-JJ-k1|k2|rg) : le dieuwrigne gère celles qu'il dirige (rappel, changement de date,
   annulation, date exceptionnelle ; demande de l'utilisateur, 4 décembre 2026). Les dates passées restent à l'admin. */
async function gereRepetition(sess, id) {
  const m = /^(\d{4}-\d{2}-\d{2})-(k1|k2|rg)$/.exec(id || "");
  return !!m && m[1] >= jourLocal() && decideChant(sess, { k: m[2] });
}

/* Répétition annulée, déplacée, ajoutée ou rétablie (par l'admin ou le dieuwrigne) : les membres du kourel sont prévenus
   (demande de l'utilisateur, 6 décembre 2026), une minute après, pour laisser corriger une erreur. Un déplacement écrit deux fiches
   (la nouvelle date, puis l'ancienne annulée ou effacée) : les deux mènent au même événement, rangé sous l'ancienne date.
   « Retirer de la liste (sans message) » ne prévient personne. */
const repAAnnoncer = new Map();
function apresProgramme(id, avant, apres, auteur) {
  const m = /^(\d{4}-\d{2}-\d{2})-(k1|k2|rg)$/.exec(id || "");
  if (!m) return;
  const attente = (cle) => repAAnnoncer.get(cle);
  const oublier = (cle) => { const e = attente(cle); if (e) { clearTimeout(e.minuteur); repAAnnoncer.delete(cle); } };
  const prevoir = (cle, ev) => {
    if (ev.de.slice(0, 10) < jourLocal()) return;
    oublier(cle);
    ev.minuteur = setTimeout(() => { repAAnnoncer.delete(cle); annoncerRepetition(ev).catch((e) => console.error(e)); }, Number(process.env.DELAI_NOTIF_REPETITION || 60000));
    repAAnnoncer.set(cle, { ...ev, auteur });
  };
  if (!apres) { if ((attente(id) || {}).sorte === "ajout") oublier(id); return; }
  if (apres.masquee) { oublier(id); return; }
  if (!avant && apres.extra && apres.deplaceeDe) return prevoir(apres.deplaceeDe, { sorte: "deplace", de: apres.deplaceeDe, vers: id, auteur });
  if (!avant && apres.extra) return prevoir(id, { sorte: "ajout", de: id, auteur });
  if (apres.annulee && !(avant && avant.annulee)) return prevoir(id, apres.deplaceeVers ? { sorte: "deplace", de: id, vers: apres.deplaceeVers, auteur } : { sorte: "annule", de: id, auteur });
  if (avant && avant.annulee && !apres.annulee) {
    if (attente(id)) oublier(id); else prevoir(id, { sorte: "retablie", de: id, auteur });
  }
}
async function annoncerRepetition(ev) {
  const lire = (x) => stock.lireDoc("programmes", x);
  const p = await lire(ev.de), q = ev.vers ? await lire(ev.vers) : null;
  if (ev.sorte === "annule" && !(p && p.annulee && !p.deplaceeVers)) return;
  if (ev.sorte === "deplace" && !(q && !q.annulee && !q.masquee)) return;
  if ((ev.sorte === "ajout" || ev.sorte === "retablie") && !(p && !p.annulee && !p.masquee)) return;
  const type = ev.de.slice(11), jour = (x) => new Date(x.slice(0, 10) + "T12:00:00").toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" });
  const membres = new Map((await stock.lireCollection("membres")).map((d) => [d.id, d.data]));
  const dest = (await stock.lireCollection("_comptes")).map((c) => c.id).filter((cid) => {
    const mb = membres.get(cid);
    return cid !== ev.auteur && actif(mb) && (type === "rg" ? !!(mb.k1 || mb.k2) : !!mb[type]);
  });
  const nom = NOMS_SEANCES[type], fiche = (ev.vers ? q : p) || {}, heure = fiche.horaire ? ", " + fiche.horaire : "", lieu = fiche.lieu ? " · ⚠️ " + fiche.lieu : "";
  const evt = fiche.evenement || (p && p.evenement) ? await stock.lireDoc("evenementsDahira", fiche.evenement || p.evenement) : null, pour = evt && !evt.annule ? " · pour " + evt.titre : "";
  const msg = ev.sorte === "annule" ? { titre: "❌ Répétition annulée", texte: nom + " · " + jour(ev.de) + (p.motifAnnulation ? " : " + p.motifAnnulation : "") + "." }
    : ev.sorte === "deplace" ? { titre: "📅 Répétition déplacée", texte: nom + " : " + jour(ev.de) + " → " + jour(ev.vers) + heure + lieu }
    : ev.sorte === "ajout" ? { titre: "📅 Répétition ajoutée", texte: nom + " · " + jour(ev.de) + heure + lieu }
    : { titre: "✅ Répétition rétablie", texte: nom + " · " + jour(ev.de) + " a bien lieu" + heure + lieu };
  await notifs.notifier(dest, { ...msg, texte: (msg.texte + pour).slice(0, 180), url: "/#seances" });
}

/* Kourel général à la place du Kourel 1 ou 2 : les membres des deux kourels sont prévenus une minute après (le temps de se raviser). */
const HORAIRES_REP = { k1: "18h - 21h", k2: "18h - 21h" };
/* Les retards et absences déjà signalés (« Je préviens ») suivent la répétition : du kourel vers la générale, et retour
   (au retour, seulement ceux venus du kourel : depuis). */
async function deplacerPrevenances(de, vers) {
  let n = 0;
  for (const d of await stock.lireCollection("prevenances")) {
    if (d.data.rep !== de || (vers.endsWith("-rg") ? false : d.data.depuis !== vers)) continue;
    const { depuis, ...reste } = d.data;
    await stock.ecrireDoc("prevenances", vers + "~" + d.data.membre, { ...reste, rep: vers, type: vers.slice(11), ...(vers.endsWith("-rg") ? { depuis: de } : {}) });
    await stock.supprimerDoc("prevenances", d.id); n++;
  }
  if (n) prevenir("prevenances");
}
const remplAAnnoncer = new Map();
function annoncerRemplacement(kid, sorte, auteur) {
  const avant = remplAAnnoncer.get(kid);
  if (avant) { clearTimeout(avant.minuteur); remplAAnnoncer.delete(kid); if (avant.sorte !== sorte) return; }
  const minuteur = setTimeout(async () => {
    remplAAnnoncer.delete(kid);
    try {
      const date = kid.slice(0, 10), k = kid.slice(11), pk = (await stock.lireDoc("programmes", kid)) || {}, pg = (await stock.lireDoc("programmes", date + "-rg")) || {};
      if (sorte === "general" ? !pk.remplaceePar : !!pk.remplaceePar) return;
      const membres = new Map((await stock.lireCollection("membres")).map((d) => [d.id, d.data]));
      const dest = (await stock.lireCollection("_comptes")).map((x) => x.id).filter((cid) => cid !== auteur && actif(membres.get(cid)) && !!(membres.get(cid).k1 || membres.get(cid).k2));
      const jour = new Date(date + "T12:00:00").toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" });
      const evt = sorte === "general" && pg.evenement ? await stock.lireDoc("evenementsDahira", pg.evenement) : null;
      const msg = sorte === "general"
        ? { titre: "🔁 Kourel général à la place du " + NOMS_SEANCES[k], texte: jour + (pg.horaire ? ", " + pg.horaire : "") + " : répétition du Kourel général." + (evt && !evt.annule ? " Pour préparer : " + evt.titre + "." : "") }
        : { titre: "↩️ " + NOMS_SEANCES[k] + " comme prévu", texte: jour + " : finalement, c’est la répétition du " + NOMS_SEANCES[k] + " (pas le Kourel général)." };
      await notifs.notifier(dest, { ...msg, texte: msg.texte.slice(0, 180), url: "/#seances" });
    } catch (e) { console.error(e); }
  }, Number(process.env.DELAI_NOTIF_REPETITION || 60000));
  remplAAnnoncer.set(kid, { sorte, minuteur });
}

/* --- Événements (Ramadan, Magal, Gamou, Kazu Rajab…) : demandes de l'utilisateur, 7 décembre 2026 ---
   evenementsDahira/{id} = { titre, date, fin (dernier jour, facultatif : Ramadan…), horaire, lieu, mot, annule, motifAnnulation, creePar, creeParNom, creeLe }
   Un événement est un contenant : ses répétitions et ses dahiras (par les dates, ou rattachées : programmes/….evenement) s'y rangent
   d'eux-mêmes, avec leur programme habituel. Le Conservatoire et l'admin créent et modifient (écriture générique, permission « suivi »).
   Tous les membres actifs sont prévenus une minute après (annonce, changement de date ou de lieu, annulation, rétablissement). */
const evAAnnoncer = new Map();
function apresEvenement(id, avant, apres, auteur) {
  const att = evAAnnoncer.get(id), sorte = att && att.sorte;
  const oublier = () => { if (att) { clearTimeout(att.minuteur); evAAnnoncer.delete(id); } };
  const prevoir = (s) => {
    oublier();
    const e = { sorte: s, minuteur: setTimeout(() => { evAAnnoncer.delete(id); annoncerEvenement(id, s, auteur).catch((er) => console.error(er)); }, Number(process.env.DELAI_NOTIF_EVENEMENT || 60000)) };
    evAAnnoncer.set(id, e);
  };
  if (!apres) { oublier(); nettoyerEvenement(id).catch((er) => console.error(er)); return; }
  if (!avant) { if (!apres.annule) prevoir("annonce"); return; }
  if (apres.annule && !avant.annule) { if (sorte === "annonce" || sorte === "retabli") oublier(); else prevoir("annule"); return; }
  if (!apres.annule && avant.annule) { if (sorte === "annule") oublier(); else prevoir("retabli"); return; }
  if (apres.annule) return;
  if (!["date", "fin", "horaire", "lieu"].some((k) => (avant[k] || "") !== (apres[k] || ""))) return;
  prevoir(sorte === "annonce" || sorte === "retabli" ? sorte : "change");
}
async function annoncerEvenement(id, sorte, auteur) {
  const e = await stock.lireDoc("evenementsDahira", id);
  const fin = e && e.fin && e.fin > e.date ? e.fin : e && e.date;
  if (!e || !e.date || fin < jourLocal() || (sorte === "annule") !== !!e.annule) return;
  const membres = new Map((await stock.lireCollection("membres")).map((d) => [d.id, d.data]));
  const dest = (await stock.lireCollection("_comptes")).map((c) => c.id).filter((cid) => cid !== auteur && actif(membres.get(cid)) && !!(membres.get(cid).k1 || membres.get(cid).k2));
  const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
  const quand = (fin !== e.date ? "Du " + jourFr(e.date) + " au " + jourFr(fin) : cap(jourFr(e.date))) + (e.horaire ? " · " + e.horaire : "");
  const msg = sorte === "annonce" ? { titre: "📣 Nouvel événement : " + e.titre, texte: quand + (e.lieu ? " · 📍 " + e.lieu : "") + ". Répétitions, dahiras et programme dans l’onglet Activités." }
    : sorte === "change" ? { titre: "📅 " + e.titre + " : changement", texte: "Maintenant : " + quand + (e.lieu ? " · 📍 " + e.lieu : "") + "." }
    : sorte === "annule" ? { titre: "❌ Événement annulé : " + e.titre, texte: (fin !== e.date ? "Du " + jourFr(e.date) + " au " + jourFr(fin) : cap(jourFr(e.date))) + (e.motifAnnulation ? " : " + e.motifAnnulation : "") + "." }
    : { titre: "✅ " + e.titre + " a bien lieu", texte: quand + "." };
  await notifs.notifier(dest, { ...msg, texte: msg.texte.slice(0, 180), url: "/#evenements/" + id });
}
/* Événement supprimé : ses répétitions rattachées restent prévues (sans le lien) ; un ancien programme d'événement (ev-…) part avec lui. */
async function nettoyerEvenement(id) {
  let n = 0;
  for (const c of await stock.lireCollection("chants")) if (c.id === "ev-" + id || c.id.startsWith("ev-" + id + "-")) { await stock.supprimerDoc("chants", c.id); n++; }
  if (n) prevenir("chants");
  let r = 0;
  for (const p of await stock.lireCollection("programmes")) if (p.data.evenement === id) { await stock.fusionnerDoc("programmes", p.id, { evenement: "" }); r++; }
  if (r) prevenir("programmes");
}

/* Commentaire sur un audio de séance : sont prévenus l'auteur de l'audio et ceux qui ont déjà commenté au même endroit
   (sur l'ensemble : ceux qui ont ajouté les audios de la séance et ceux qui ont commenté l'ensemble), sauf l'auteur du commentaire.
   Plusieurs commentaires à la suite au même endroit : une seule notification, une minute après le dernier (demande de l'utilisateur, 6 décembre 2026). */
const comsAAnnoncer = new Map();
function annoncerCommentaire(sid, audio, depuis) {
  const cle = sid + "~" + audio, e = comsAAnnoncer.get(cle) || { depuis };
  clearTimeout(e.minuteur);
  e.minuteur = setTimeout(() => { comsAAnnoncer.delete(cle); envoyerAnnonceCommentaires(sid, audio, e.depuis).catch((er) => console.error(er)); }, Number(process.env.DELAI_NOTIF_COMMENTAIRE || 60000));
  comsAAnnoncer.set(cle, e);
}
async function envoyerAnnonceCommentaires(sid, audio, depuis) {
  const coms = (await stock.lireCollection("commentairesAudios")).map((d) => d.data).filter((c) => c.seance === sid && (c.audio || "") === audio);
  const nouveaux = coms.filter((c) => c.le >= depuis);
  if (!nouveaux.length) return;
  const audios = (await stock.lireCollection("audiosSeances")).map((d) => ({ id: d.id, ...d.data })).filter((a) => a.seance === sid);
  const cible = audio ? audios.find((a) => a.id === audio) : null;
  if (audio && !cible) return;
  const interesses = new Set([...(audio ? [cible.par] : audios.map((a) => a.par)), ...coms.map((c) => c.membre)]);
  const membres = new Map((await stock.lireCollection("membres")).map((d) => [d.id, d.data]));
  const s = (await stock.lireDoc("seances", sid)) || {};
  const jour = new Date(String(s.date || sid.slice(0, 10)) + "T12:00:00").toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" });
  const sur = audio ? libelleAudio(cible) : "les audios du " + (NOMS_SEANCES[s.type] || "kourel") + " du " + jour;
  for (const mid of interesses) {
    if (!mid || !actif(membres.get(mid))) continue;
    const pourLui = nouveaux.filter((c) => c.membre !== mid);
    if (!pourLui.length) continue;
    const un = pourLui.length === 1 ? pourLui[0] : null;
    await notifs.notifier([mid], {
      titre: un ? "💬 " + un.nom + " a commenté" : "💬 " + pourLui.length + " nouveaux commentaires",
      texte: ((un ? "« " + un.texte + " »" : [...new Set(pourLui.map((c) => c.nom))].join(", ")) + " · sur " + sur).slice(0, 180),
      url: "/#audios"
    });
  }
}

/* --- Lecture partagée (Ramadan, Magal, Gamou…) : demande de l'utilisateur, 7 décembre 2026 ---
   lectures/{id} = { titre, debut, fin, intention, creePar, creeParNom, creeLe, complet, completLe, completAnnonce,
     khassidas: [{ id, khassida (répertoire) ou "", titre, vers, parts: [{ id, num, nb, de, a, pris, prisNom, prisLe, lu, luLe, luPar }] }] }
   Le Conservatoire et l'admin la lancent et la gèrent (ajouter un khassida, confier ou libérer une part, corriger).
   Chaque membre prend une part (3 non lues au plus à la fois), la lit chez lui, puis la marque « lue » à partir du premier jour.
   Tout le monde voit qui lit quoi (comme les Taris : ça motive). Écriture seulement par /api/lectures (verrou par lecture). */
const ISO_JOUR = /^\d{4}-\d{2}-\d{2}$/;
const verrousLecture = new Map();
function avecVerrou(cle, fn) {
  const p = (verrousLecture.get(cle) || Promise.resolve()).then(fn, fn);
  verrousLecture.set(cle, p.catch(() => {}));
  return p;
}
function partsDe(vers, nb) {
  nb = Math.max(1, Math.min(20, Math.floor(Number(nb) || 1)));
  if (vers && nb > vers) nb = vers;
  const l = [];
  let de = 1;
  for (let i = 0; i < nb; i++) {
    const n = vers ? Math.floor(vers / nb) + (i < vers % nb ? 1 : 0) : 0;
    l.push({ id: crypto.randomBytes(4).toString("hex"), num: i + 1, nb, de: vers && nb > 1 ? de : null, a: vers && nb > 1 ? de + n - 1 : null,
      pris: null, prisNom: "", prisLe: 0, lu: false, luLe: 0, luPar: "" });
    de += n;
  }
  return l;
}
async function khassidaDeLecture(c) {
  const kh = c && c.khassida && nomValide(String(c.khassida)) ? await stock.lireDoc("khassidas", String(c.khassida)) : null;
  const titre = kh ? kh.titre : String((c && c.titre) || "").trim().slice(0, 120);
  if (!titre) return null;
  const v = Math.floor(Number(c.vers) || 0), vers = kh && Number(kh.vers) > 0 ? Number(kh.vers) : (v > 0 && v <= 2000 ? v : null);
  return { id: crypto.randomBytes(4).toString("hex"), khassida: kh ? String(c.khassida) : "", titre, vers, parts: partsDe(vers, c.parts) };
}
const toutesLesParts = (L) => (L.khassidas || []).flatMap((k) => (k.parts || []).map((p) => ({ k, p })));
const lectureComplete = (L) => { const t = toutesLesParts(L); return t.length > 0 && t.every((x) => x.p.lu); };
function libellePart(k, p) {
  if (p.nb > 1) return k.titre + (p.de ? (p.de === p.a ? ", beuyite " + p.de : ", beuyites " + p.de + " à " + p.a) : ", partie " + p.num + " sur " + p.nb);
  return k.titre + (k.vers ? ", en entier" : "");
}
const jourFr = (iso) => new Date(iso + "T12:00:00").toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" });
/* Tous ceux qui ont un accès (un membre en pause aussi : la lecture n'est pas une présence), sauf les partis. */
async function lecteursPossibles(sauf) {
  const membres = new Map((await stock.lireCollection("membres")).map((d) => [d.id, d.data]));
  return (await stock.lireCollection("_comptes")).map((c) => c.id).filter((id) => id !== sauf && membres.has(id) && (membres.get(id).statut || "actif") !== "parti");
}
const minuteursLecture = new Map();
function plusTard(cle, fn) {
  clearTimeout(minuteursLecture.get(cle));
  minuteursLecture.set(cle, setTimeout(() => { minuteursLecture.delete(cle); fn().catch((e) => console.error(e)); }, Number(process.env.DELAI_NOTIF_LECTURE || 60000)));
}
/* Lancement : tout le monde est prévenu une minute après (le temps de corriger), avec le lien pour choisir sa part. */
function annoncerLecture(id, auteur) {
  plusTard("lance~" + id, async () => {
    const L = await stock.lireDoc("lectures", id);
    if (!L || L.fin < jourLocal()) return;
    const n = toutesLesParts(L).length;
    await notifs.notifier(await lecteursPossibles(auteur), { titre: "🌙 " + L.titre,
      texte: ("Choisissez votre part : " + n + " part" + (n > 1 ? "s" : "") + " à se répartir, du " + jourFr(L.debut) + " au " + jourFr(L.fin) + ".").slice(0, 180), url: "/#lectures/" + id });
  });
}
/* Dernière part lue : tout le monde est prévenu une seule fois (une minute après, au cas où la case était cochée par erreur). */
function annoncerLectureComplete(id) {
  plusTard("complete~" + id, async () => {
    const L = await stock.lireDoc("lectures", id);
    if (!L || !lectureComplete(L) || L.completAnnonce) return;
    await stock.fusionnerDoc("lectures", id, { completAnnonce: true });
    const n = toutesLesParts(L).length;
    await notifs.notifier(await lecteursPossibles(null), { titre: "🤲 " + L.titre + " : lecture complète",
      texte: "Alhamdoulillah ! Les " + n + " parts ont été lues. Merci à tous.", url: "/#lectures/" + id });
  });
}

/* Ce qu'un compte voit d'une collection selon son rôle. */
function filtrerPour(sess, col, docs, mesSeances) {
  if (sess.admin) return docs;
  if (peut(sess, "suivi")) {
    // Conservatoire : tout le suivi, mais jamais les numéros WhatsApp des membres.
    if (col === "membres") return docs.map((d) => { const { telephone, ...data } = d.data; return { id: d.id, data }; });
    return docs;
  }
  return filtrerPourMembre(col, docs, sess.membre, sess.discipline, mesSeances);
}

/* Khassidas visibles par un membre (null = tous : administrateur, Conservatoire et commission de discipline).
   Un membre voit : les khassidas de son ou ses kourels, ceux sans kourel indiqué, ceux prévus au programme
   d'une répétition générale à venir (les deux kourels la chantent ensemble) ou d'une répétition à venir de son kourel,
   et ceux d'un Tari qui le concerne et qu'il n'a pas encore maîtrisé (même règle que la page : Tari pour tous,
   pour les absents s'il était absent, ou individuel ; état « maîtrisé » = plus besoin). */
const aujourdhui = () => { const d = new Date(); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); };
const KOURELS = { k1: ["k1"], k2: ["k2"], k1k2: ["k1", "k2"] };
async function khassidasVisibles(sess) {
  // La commission de discipline suit les Taris de tous les kourels (qui doit quoi, qui l'a maîtrisé) : elle voit tout le répertoire.
  if (peut(sess, "suivi") || sess.discipline) return null;
  const m = (await stock.lireDoc("membres", sess.membre)) || {};
  const ok = new Set(), t = aujourdhui();
  for (const d of await stock.lireCollection("khassidas")) {
    const ks = KOURELS[d.data.kourel];
    if (!ks || ks.some((k) => m[k])) ok.add(d.id);
  }
  for (const p of await stock.lireCollection("programmes")) {
    const date = p.id.slice(0, 10), type = p.id.slice(11);
    if (p.data.khassida && !p.data.annulee && date >= t && (type === "rg" || m[type])) ok.add(p.data.khassida);
  }
  // Programme de chant à venir de son kourel (ou des deux kourels ensemble) : khassidas retenus.
  for (const c of await stock.lireCollection("chants")) {
    const info = await infoChantComplet(c.id);
    if (!info || info.date < t || !info.kourels.some((k) => m[k])) continue;
    for (const x of chantsPublies(c.data)) if (x.khassida) ok.add(x.khassida);
  }
  // Lecture partagée en cours ou à venir : ses khassidas s'ouvrent pour tous ceux qui lisent.
  for (const l of await stock.lireCollection("lectures")) {
    if (l.data.fin && l.data.fin >= t) for (const k of l.data.khassidas || []) if (k.khassida) ok.add(k.khassida);
  }
  for (const s of await stock.lireCollection("seances")) {
    const kh = s.data.tariDetail && s.data.tariDetail.khassida;
    if (kh && tariConcerneServeur(s.data, sess.membre) && etatTariServeur(s.data, sess.membre) !== "maitrise") ok.add(kh);
  }
  return ok;
}

/* Départ définitif : l'accès du membre est supprimé (déconnecté partout, demande en cours effacée).
   S'il revient, il refait une demande avec le lien du groupe. */
async function apresMembre(col, id, avant) {
  if (col !== "membres" || !id) return;
  const m = await stock.lireDoc("membres", id);
  if (m && avant) await retirerDesSeancesAVenir(id, avant, m);
  if (!m || m.statut !== "parti") return;
  await comptes.revoquer(id); // refusé s'il s'agit du dernier administrateur
  await comptes.refuser(id);
  prevenir("_comptes");
}

/* Un membre retiré d'un kourel, mis en pause ou parti quitte aussi les séances de ce kourel pas encore passées (celle du jour comprise),
   si rien n'a été noté pour lui : l'historique des séances passées ne change pas (remarques de l'utilisateur, 26 et 28 novembre 2026).
   En pause, il garde son accès et voit toujours les activités de son kourel, mais il ne compte plus dans les séances. */
const jourLocal = () => new Date().toLocaleDateString("en-CA", { timeZone: process.env.FUSEAU || "America/Toronto" });
/* « Je préviens » : le jour de la répétition, environ 2 h 30 avant le début (horaire du programme, sinon 18h), le dieuwrigne qui la
   dirige (général : celui du Kourel 1 ; sans dieuwrigne : les administrateurs) reçoit un seul récapitulatif des retards et absences
   prévenus. Rien n'est envoyé s'il n'y en a pas. Une fois envoyé, c'est noté (_recapsPrevenances) pour ne pas le renvoyer. */
const AVANCE_RECAP_MIN = Number(process.env.AVANCE_RECAP_PREVENANCES || 150);
const NOMS_REP = { k1: "Kourel 1", k2: "Kourel 2", rg: "Répétition générale" };
/* La base n'est lue que si c'est utile : la lire toutes les 5 minutes l'empêchait de se mettre en veille et épuisait le quota mensuel
   de Neon (31 décembre 2026). recapVeille retient les jours qui ont des prévenances et, pour aujourd'hui, la minute à partir de laquelle
   un récapitulatif peut partir ; prevenir() l'oublie dès qu'une prévenance ou un programme change. */
let recapVeille = null, recapVersion = 0; // { jours: Set, jour, des }
async function recapPrevenances() {
  if (pause.active) return;
  const auj = jourLocal();
  const maintenant = new Date().toLocaleTimeString("en-GB", { timeZone: process.env.FUSEAU || "America/Toronto", hour12: false }).split(":");
  const minutes = Number(maintenant[0]) * 60 + Number(maintenant[1]);
  if (recapVeille && (!recapVeille.jours.has(auj) || (recapVeille.jour === auj && minutes < recapVeille.des))) return;
  const version = recapVersion, toutes = await stock.lireCollection("prevenances"), l = toutes.filter((d) => d.data.date === auj);
  let des = Infinity; // prochaine minute utile aujourd'hui
  const retenir = () => { if (version === recapVersion) recapVeille = { jours: new Set(toutes.map((d) => d.data.date)), jour: auj, des }; };
  if (!l.length) return retenir();
  const parRep = new Map();
  for (const d of l) { if (!parRep.has(d.data.rep)) parRep.set(d.data.rep, []); parRep.get(d.data.rep).push(d.data); }
  const faits = (await stock.lireDoc("_recapsPrevenances", auj)) || {};
  for (const [rid, liste] of parRep) {
    if (faits[rid]) continue;
    const prog = (await stock.lireDoc("programmes", rid)) || {};
    if (prog.annulee) continue;
    const h = /(\d{1,2})\s*h\s*(\d{2})?/i.exec(prog.horaire || "") || [null, "18", "0"], debut = Number(h[1]) * 60 + Number(h[2] || 0);
    if (minutes < debut - AVANCE_RECAP_MIN) { des = Math.min(des, debut - AVANCE_RECAP_MIN); continue; }
    if (minutes > debut + 60) continue;
    const type = rid.slice(11), dw = ((((await stock.lireDoc("reglages", "kourels")) || {}).dieuwrigne) || {})[type === "k2" ? "k2" : "k1"];
    const dest = dw ? [dw] : await admins();
    const abs = liste.filter((x) => x.statut === "absence"), ret = liste.filter((x) => x.statut === "retard");
    const compte = [abs.length ? abs.length + " absence" + (abs.length > 1 ? "s" : "") : "", ret.length ? ret.length + " retard" + (ret.length > 1 ? "s" : "") : ""].filter(Boolean).join(" et ");
    await notifs.notifier(dest, { titre: "📋 " + NOMS_REP[type] + " aujourd’hui : " + compte + " prévenu" + (liste.length > 1 ? "s" : ""),
      texte: liste.map((x) => x.nom + " (" + (x.statut === "absence" ? "absent" : "retard" + (x.heure ? ", " + x.heure : "")) + (x.motif ? ", " + x.motif.toLowerCase() : "") + ")").join(" · ").slice(0, 300),
      url: "/#seances" }).catch((e) => console.error(e));
    faits[rid] = Date.now();
    await stock.ecrireDoc("_recapsPrevenances", auj, faits);
  }
  retenir();
}
setInterval(() => recapPrevenances().catch((e) => console.error(e)), 5 * 60000);
setTimeout(() => recapPrevenances().catch((e) => console.error(e)), 20000);
async function retirerDesSeancesAVenir(id, avant, m) {
  const actif = (x) => (x.statut || (x.actif === false ? "pause" : "actif")) === "actif";
  const dans = (x, t) => (t === "rg" ? !!(x.k1 || x.k2) : !!x[t]) && actif(x);
  const t0 = jourLocal();
  for (const d of await stock.lireCollection("seances")) {
    const s = d.data;
    if (!s.date || s.date < t0 || !(s.participants || []).includes(id)) continue;
    if (!dans(avant, s.type) || dans(m, s.type)) continue;   // il n'a pas quitté ce kourel
    const note = ((s.statuts || {})[id] || "P") !== "P" || (s.prevenus || {})[id] || (s.retardsPrevenus || {})[id] || (s.discipline || {})[id]
      || (s.tariEtat || {})[id] || (s.tariRecu || {})[id] || (s.tariIndividuel || {})[id] || (s.tariChoisis || {})[id];
    if (note) continue;
    const statuts = { ...(s.statuts || {}) };
    delete statuts[id];
    await stock.ecrireDoc("seances", d.id, { ...s, participants: s.participants.filter((x) => x !== id), statuts });
    prevenir("seances");
  }
}

async function api(req, res, parts, sess) {
  /* --- Connexion (sans session) --- */
  if (parts[0] === "connexion" && req.method === "POST") {
    if (tropDEchecs(req)) return json(res, 429, { code: "rate_limited", message: "Trop d’essais. Réessayez dans un quart d’heure." });
    const corps = await lireCorps(req);
    const r = await comptes.connecter(corps.identifiant, corps.motDePasse, await stock.lireCollection("membres"));
    if (r.erreur === "attente") return json(res, 403, { code: "attente", message: "Votre demande d’accès est bien reçue : elle attend la validation de l’admin. Vous serez prévenu sur WhatsApp." });
    if (r.erreur === "ambigu") return json(res, 401, { code: "ambigu", message: "Plusieurs membres ont ce nom : tapez votre numéro WhatsApp, ou votre prénom et votre nom." });
    if (r.erreur) noterEchec(req); else echecs.delete(ipDe(req));
    if (r.erreur === "expire") return json(res, 401, { code: "expire", message: "Ce mot de passe temporaire a expiré. Demandez-en un nouveau à l’admin." });
    if (r.erreur === "inconnu") return json(res, 401, { code: "identifiants", message: "Aucun accès à ce numéro ou ce nom. Tapez le numéro WhatsApp donné à l’inscription. Pas encore inscrit ? Ouvrez le lien d’inscription partagé dans le groupe WhatsApp du Kourel." });
    if (r.erreur) return json(res, 401, { code: "identifiants", message: "Mot de passe incorrect." });
    return json(res, 200, { ok: true, doitChanger: r.temporaire }, { "Set-Cookie": cookieSession(req, r.jeton, DUREE_SESSION / 1000) });
  }
  /* --- Inscription libre (sans session) : lien du groupe WhatsApp, puis validation par un administrateur --- */
  if (parts[0] === "inscription") {
    const corps = req.method === "POST" ? await lireCorps(req) : {};
    const code = req.method === "POST" ? corps.c : new URL(req.url, "http://x").searchParams.get("c");
    if (!(await comptes.codeValide(code))) return json(res, 404, { code: "lien", message: "Ce lien d’inscription n’est plus valable. Demandez le nouveau lien à l’admin." });
    const membres = (await stock.lireCollection("membres")).filter((m) => m.data.statut !== "parti");
    if (req.method === "GET") {
      const etats = await comptes.etatDemandes();
      return json(res, 200, { membres: membres.map((m) => ({ id: m.id, nom: m.data.nom, etat: etats[m.id] || "libre" })).sort((a, b) => a.nom.localeCompare(b.nom, "fr")) });
    }
    if (req.method !== "POST") return json(res, 405, { code: "invalid_argument" });
    if (tropDInscriptions(req)) return json(res, 429, { code: "rate_limited", message: "Trop de demandes depuis cet appareil. Réessayez dans une heure." });
    const m = membres.find((x) => x.id === corps.membre);
    if (!m) return json(res, 400, { code: "membre", message: "Choisissez votre nom dans la liste." });
    // Un compte administrateur ne se réinitialise jamais par le lien du groupe (personne ne peut demander à sa place).
    const existant = (await comptes.liste())[m.id];
    if (existant && existant.admin) return json(res, 403, { code: "admin", message: "Pour ce compte, le mot de passe se change uniquement auprès de l’admin." });
    const tel = chiffres(corps.telephone);
    if (tel.length < 10 || tel.length > 15) return json(res, 400, { code: "telephone", message: "Saisissez votre numéro WhatsApp complet (10 chiffres au moins)." });
    if (typeof corps.motDePasse !== "string" || corps.motDePasse.length < 8) return json(res, 400, { code: "court", message: "Choisissez un mot de passe d’au moins 8 caractères." });
    await comptes.demander(m.id, String(corps.telephone).trim().slice(0, 30), corps.motDePasse);
    prevenir("_comptes");
    admins().then((l) => notifs.notifier(l, { titre: "Nouvelle demande d’accès", texte: m.data.nom + " demande l’accès à la plateforme : à valider.", url: "/#reglages/acces" })).catch((e) => console.error(e));
    return json(res, 200, { ok: true, identifiant: m.id, nom: m.data.nom, telephone: String(corps.telephone).trim() });
  }
  // Visite guidée des onglets : vue une fois par personne (enregistré sur son compte, valable sur tous ses appareils).
  // Nouveautés (bulle affichée une seule fois, ex. « programme ») : enregistrées aussi sur le compte.
  if (parts[0] === "moi" && (parts[1] === "tour" || parts[1] === "vu") && req.method === "POST") {
    if (!sess) return json(res, 401, { code: "non_connecte" });
    if (parts[1] === "tour") await stock.fusionnerDoc("_comptes", sess.membre, { tourVu: Date.now() });
    else {
      const cle = String((await lireCorps(req)).cle || "");
      if (!/^[a-z0-9-]{1,40}$/.test(cle)) return json(res, 400, { code: "invalid_argument" });
      await stock.fusionnerDoc("_comptes", sess.membre, { vu: { [cle]: Date.now() } });
    }
    return json(res, 200, { ok: true });
  }
  if (parts[0] === "moi") {
    if (!sess) return json(res, 200, { connecte: false, aucunCompte: await comptes.aucunCompte() });
    const m = await stock.lireDoc("membres", sess.membre), c = (await stock.lireDoc("_comptes", sess.membre)) || {};
    return json(res, 200, { connecte: true, membre: sess.membre, nom: m ? m.nom : sess.membre, admin: sess.admin, discipline: !!sess.discipline, role: roleDe(sess), doitChanger: sess.temporaire, tourVu: !!c.tourVu, vu: Object.keys(c.vu || {}), k1: !!(m && m.k1), k2: !!(m && m.k2) });
  }
  if (parts[0] === "deconnexion" && req.method === "POST") {
    if (sess) await comptes.deconnecter(sess.id);
    return json(res, 200, { ok: true }, { "Set-Cookie": cookieSession(req, "", 0) });
  }
  if (!sess) return json(res, 401, { code: "non_connecte", message: "Connexion nécessaire." });
  if (parts[0] === "mot-de-passe" && req.method === "POST") {
    const corps = await lireCorps(req);
    const r = await comptes.changer(sess.membre, sess.id, corps.actuel, corps.nouveau);
    const msg = { actuel: "Le mot de passe actuel est incorrect.", court: "Choisissez au moins 8 caractères.", identique: "Choisissez un mot de passe différent de l’ancien.", compte: "Compte introuvable." };
    return r.erreur ? json(res, 400, { code: r.erreur, message: msg[r.erreur] }) : json(res, 200, { ok: true });
  }
  if (sess.temporaire) return json(res, 403, { code: "doit_changer", message: "Choisissez d’abord votre mot de passe." });

  /* --- Notifications sur le téléphone (voir notifications.mjs) --- */
  if (parts[0] === "notifs") {
    if (parts[1] === "cle" && req.method === "GET") return json(res, 200, { cle: notifs.clePublique, abonne: (await notifs.abonnes()).has(sess.membre) });
    if (parts[1] === "resume" && req.method === "GET") {
      const d = (await notifs.dernier(sess.membre)) || {};
      return json(res, 200, { titre: d.titre || "Conservatoire", texte: d.texte || "Du nouveau sur la plateforme.", url: d.url || "/", badge: await badgePour(sess.membre) });
    }
    if (parts[1] === "badge" && req.method === "GET") return json(res, 200, { badge: await badgePour(sess.membre) });
    if (parts[1] === "abonnement" && req.method === "POST") {
      const c = await lireCorps(req);
      if (c.retirer) { await notifs.desabonner(sess.membre, c.endpoint); return json(res, 200, { ok: true }); }
      if (!(await notifs.abonner(sess.membre, c.abonnement))) return json(res, 400, { code: "invalid_argument", message: "Abonnement refusé." });
      return json(res, 200, { ok: true });
    }
    if (parts[1] === "essai" && req.method === "POST") {
      const n = await notifs.notifier([sess.membre], { titre: "🔔 Notifications activées", texte: "Vous serez prévenu ici : Taris à enregistrer ou à écouter, réponses du Conservatoire.", url: "/#moi" });
      return json(res, 200, { ok: true, envoyes: n });
    }
    return json(res, 405, { code: "invalid_argument" });
  }

  /* --- Mises à jour en direct --- */
  if (parts[0] === "evenements") {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
    res.write("retry: 3000\n\n");
    const c = { res };
    clients.add(c);
    const battement = setInterval(() => res.write(": \n\n"), 25000);
    req.on("close", () => { clearInterval(battement); clients.delete(c); });
    return;
  }

  /* --- Boîte à idées et support ---
     Idées (_idees) : tout membre envoie, signé ou anonyme. Le Conservatoire et l'administrateur les lisent et répondent.
     Anonymat total (choix de l'utilisateur) : pour une idée anonyme, l'auteur n'est jamais enregistré, personne
     (ni le Conservatoire, ni l'administrateur, ni la base) ne peut savoir qui l'a écrite. L'auteur la retrouve
     grâce à son identifiant aléatoire, gardé sur son appareil (?ids=…).
     Idée rendue publique (public: true) : seul l'administrateur décide (choix de l'utilisateur, 24 novembre 2026) ;
     tous les membres voient alors le texte et la réponse, jamais le nom de l'auteur. Le Conservatoire lit et répond, sans publier.
     Support (_support) : un membre signale un souci ; seul l'administrateur le lit et répond.
     Chacun retrouve ses propres envois (avec la réponse) dans Mon espace. */
  if ((parts[0] === "idees" || parts[0] === "support") && !sess.temporaire) {
    const col = "_" + parts[0], id = parts[1], lecteur = parts[0] === "idees" ? peut(sess, "suivi") : sess.admin;
    const noms = Object.fromEntries((await stock.lireCollection("membres")).map((d) => [d.id, d.data.nom]));
    const mesAnonymes = new Set((new URL(req.url, "http://x").searchParams.get("ids") || "").split(",").filter((x) => /^[0-9a-f]{32}$/.test(x)));
    const vue = (d) => {
      const moi = (!!d.data.auteur && d.data.auteur === sess.membre) || (!!d.data.anonyme && mesAnonymes.has(d.id));
      // Idée publique vue par un autre membre : le texte et la réponse seulement, sans auteur.
      if (!lecteur && !moi) return { id: d.id, type: d.data.type, texte: d.data.texte, creeLe: d.data.creeLe, reponse: d.data.reponse, public: true, publieLe: d.data.publieLe, moi: false };
      const x = { id: d.id, ...d.data, moi };
      if (x.anonyme) delete x.auteur;
      if (x.auteur) x.nom = noms[x.auteur] || x.auteur;
      return x;
    };
    if (!id && req.method === "GET") {
      const docs = (await stock.lireCollection(col)).filter((d) => lecteur || d.data.auteur === sess.membre || (d.data.anonyme && mesAnonymes.has(d.id)) || (col === "_idees" && d.data.public));
      return json(res, 200, { docs: docs.map(vue).sort((a, b) => b.creeLe - a.creeLe), lecteur });
    }
    if (!id && req.method === "POST") {
      const c = await lireCorps(req), texte = String(c.texte || "").trim().slice(0, 3000);
      if (texte.length < 3) return json(res, 400, { code: "court", message: "Écrivez votre message avant d’envoyer." });
      if (tropDenvois(sess.membre)) return json(res, 429, { code: "trop", message: "Trop d’envois rapprochés : réessayez dans une heure." });
      const anonyme = parts[0] === "idees" && !!c.anonyme;
      // Idée anonyme : identifiant long et aléatoire (sert de clé à son auteur), et aucun nom enregistré.
      const nid = anonyme ? crypto.randomBytes(16).toString("hex") : Date.now().toString(36) + crypto.randomBytes(3).toString("hex");
      const doc = parts[0] === "idees"
        ? { ...(anonyme ? {} : { auteur: sess.membre }), anonyme, type: ["idee", "suggestion", "positif", "ameliorer"].includes(c.type) ? c.type : "idee", texte, creeLe: Date.now(), statut: "nouveau" }
        : { auteur: sess.membre, texte, contexte: String(c.contexte || "").slice(0, 300), creeLe: Date.now(), statut: "ouvert" };
      await stock.ecrireDoc(col, nid, doc); prevenir(col);
      if (parts[0] === "support") admins().then((l) => notifs.notifier(l.filter((x) => x !== sess.membre), { titre: "🛟 Souci signalé", texte: (noms[sess.membre] || "Un membre") + " : " + texte.slice(0, 120), url: "/#messages" })).catch((e) => console.error(e));
      return json(res, 200, { ok: true, id: nid });
    }
    if (id && req.method === "PATCH") {
      if (!lecteur || !nomValide(id)) return json(res, 403, { code: "invalid_argument", message: "Réservé au Conservatoire." });
      const c = await lireCorps(req), maj = {};
      if (["nouveau", "lu", "traite", "ouvert", "resolu"].includes(c.statut)) maj.statut = c.statut;
      if (typeof c.reponse === "string") { maj.reponse = c.reponse.trim().slice(0, 3000); maj.reponduLe = Date.now(); maj.reponduPar = noms[sess.membre] || sess.membre; }
      if (c.public !== undefined) {
        if (col !== "_idees" || !sess.admin) return json(res, 403, { code: "invalid_argument", message: "Seul l’administrateur peut rendre une idée visible à tous." });
        maj.public = !!c.public; maj.publieLe = c.public ? Date.now() : null; maj.publiePar = c.public ? (noms[sess.membre] || sess.membre) : null;
      }
      if (!(await stock.fusionnerDoc(col, id, maj))) return json(res, 404, { code: "not_found" });
      prevenir(col); return json(res, 200, { ok: true });
    }
    return json(res, 405, { code: "invalid_argument" });
  }

  /* --- Erreurs signalées dans un beuyite (_signalements) ---
     Tout membre connecté signale une erreur depuis la page d'un khassida (texte arabe, phonétique, traduction, audio…).
     Le Conservatoire et l'admin les voient (Mon espace › Boîte à idées › Erreurs signalées), sont prévenus, et les marquent
     « corrigé » ou « pas une erreur » ; la correction elle-même se fait dans la page du khassida. Chacun suit les siens.
       GET   signalements          les siens (tous pour le Conservatoire et l'admin)
       POST  signalements          { dossier, seg, libelle, quoi, texte, extrait }
       PATCH signalements/<id>     { statut: ouvert | corrige | non, reponse } (Conservatoire, admin)
       DELETE signalements/<id>    son auteur le retire, tant que le Conservatoire ne l'a pas traité (statut ouvert)
       POST  signalements/<id>/message { texte }  échange écrit sur le signalement (demande de l'utilisateur, 13 décembre 2026) :
             le Conservatoire ou l'admin demande une précision, l'auteur répond ; chacun est prévenu. fil: [{ par, parNom, texte, le }] */
  if (parts[0] === "signalements" && !sess.temporaire) {
    const id = parts[1], lecteur = peut(sess, "suivi");
    const noms = Object.fromEntries((await stock.lireCollection("membres")).map((d) => [d.id, d.data.nom]));
    const vue = (d) => ({ id: d.id, ...d.data, nom: noms[d.data.auteur] || d.data.auteur, moi: d.data.auteur === sess.membre });
    if (!id && req.method === "GET") {
      const docs = (await stock.lireCollection("_signalements")).filter((d) => lecteur || d.data.auteur === sess.membre);
      return json(res, 200, { docs: docs.map(vue).sort((x, y) => y.creeLe - x.creeLe), lecteur });
    }
    if (!id && req.method === "POST") {
      const c = await lireCorps(req), texte = String(c.texte || "").trim().slice(0, 2000), dossier = String(c.dossier || "");
      if (texte.length < 3) return json(res, 400, { code: "court", message: "Décrivez l’erreur avant d’envoyer." });
      if (!/^[\w-]+$/.test(dossier)) return json(res, 400, { code: "invalid_argument", message: "Khassida inconnu." });
      const fiche = await fsp.readFile(path.join(PLATEFORME, "khassidas", dossier, "fiche.json"), "utf8").then(JSON.parse, () => null);
      if (!fiche) return json(res, 400, { code: "invalid_argument", message: "Khassida inconnu." });
      if (tropDenvois(sess.membre)) return json(res, 429, { code: "trop", message: "Trop d’envois rapprochés : réessayez dans une heure." });
      const QUOI = ["arabe", "phonetique", "traduction", "audio", "autre"];
      const doc = { auteur: sess.membre, khassida: fiche.id || dossier, dossier, titre: fiche.titre || dossier,
        seg: String(c.seg || "").replace(/[^\w-]/g, "").slice(0, 20), libelle: String(c.libelle || "").slice(0, 60),
        quoi: QUOI.includes(c.quoi) ? c.quoi : "autre", texte, extrait: String(c.extrait || "").slice(0, 400), creeLe: Date.now(), statut: "ouvert" };
      const nid = Date.now().toString(36) + crypto.randomBytes(3).toString("hex");
      await stock.ecrireDoc("_signalements", nid, doc); prevenir("_signalements");
      lecteursTaris(sess.membre).then((l) => notifs.notifier(l, { titre: "📖 Erreur signalée", texte: (noms[sess.membre] || "Un membre") + " · " + doc.titre + (doc.libelle ? ", " + doc.libelle.toLowerCase() : "") + " : " + texte.slice(0, 100), url: "/#messages" })).catch((e) => console.error(e));
      return json(res, 200, { ok: true, id: nid });
    }
    if (id && parts[2] === "message" && req.method === "POST") {
      const d = nomValide(id) ? await stock.lireDoc("_signalements", id) : null;
      if (!d) return json(res, 404, { code: "not_found", message: "Ce signalement n’existe plus." });
      const auteur = d.auteur === sess.membre;
      if (!auteur && !lecteur) return json(res, 403, { code: "invalid_argument", message: "Réservé à l’auteur du signalement et au Conservatoire." });
      const texte = String((await lireCorps(req)).texte || "").trim().slice(0, 1000);
      if (!texte) return json(res, 400, { code: "court", message: "Écrivez votre message avant d’envoyer." });
      const fil = Array.isArray(d.fil) ? d.fil : [];
      if (fil.length >= 60) return json(res, 409, { code: "plein", message: "Cet échange est complet." });
      if (auteur && tropDenvois(sess.membre)) return json(res, 429, { code: "trop", message: "Trop d’envois rapprochés : réessayez dans une heure." });
      const parNom = noms[sess.membre] || sess.membre;
      await sousVerrou("_signalements/" + id, async () => {
        const x = await stock.lireDoc("_signalements", id);
        if (!x) return;
        x.fil = (Array.isArray(x.fil) ? x.fil : []).concat([{ par: sess.membre, parNom, texte, le: Date.now() }]);
        await stock.ecrireDoc("_signalements", id, x);
      });
      prevenir("_signalements");
      const sujet = d.titre + (d.libelle ? ", " + d.libelle.toLowerCase() : "");
      if (!auteur) notifs.notifier([d.auteur], { titre: "📖 Question sur votre signalement", texte: parNom + " · " + sujet + " : " + texte.slice(0, 120), url: "/#moi/idees" }).catch((e) => console.error(e));
      else {
        // L'auteur répond : on prévient ceux du Conservatoire qui lui ont écrit (sinon tout le Conservatoire).
        const ecrit = [...new Set(fil.map((m) => m.par).filter((p) => p && p !== sess.membre))];
        (ecrit.length ? Promise.resolve(ecrit) : lecteursTaris(sess.membre))
          .then((l) => notifs.notifier(l, { titre: "💬 Réponse sur un signalement", texte: parNom + " · " + sujet + " : " + texte.slice(0, 120), url: "/#messages" })).catch((e) => console.error(e));
      }
      return json(res, 200, { ok: true });
    }
    if (id && req.method === "PATCH") {
      if (!lecteur || !nomValide(id)) return json(res, 403, { code: "invalid_argument", message: "Réservé au Conservatoire." });
      const c = await lireCorps(req), maj = {};
      if (["ouvert", "corrige", "non"].includes(c.statut)) { maj.statut = c.statut; maj.traiteLe = Date.now(); maj.traitePar = noms[sess.membre] || sess.membre; }
      if (typeof c.reponse === "string") maj.reponse = c.reponse.trim().slice(0, 1000);
      if (!(await stock.fusionnerDoc("_signalements", id, maj))) return json(res, 404, { code: "not_found" });
      prevenir("_signalements"); return json(res, 200, { ok: true });
    }
    if (id && req.method === "DELETE") {
      const d = nomValide(id) ? await stock.lireDoc("_signalements", id) : null;
      if (!d) return json(res, 404, { code: "not_found", message: "Ce signalement n’existe plus." });
      if (d.auteur !== sess.membre) return json(res, 403, { code: "invalid_argument", message: "Seul son auteur peut retirer ce signalement." });
      if (d.statut !== "ouvert") return json(res, 409, { code: "traite", message: "Le Conservatoire a déjà traité ce signalement : il ne peut plus être retiré." });
      await stock.supprimerDoc("_signalements", id);
      prevenir("_signalements"); return json(res, 200, { ok: true });
    }
    return json(res, 405, { code: "invalid_argument" });
  }

  /* --- Programme de chant (répétitions et dahiras) ---
     chants/{clé} = { items: [{ id, khassida, titre, ere, statut: "retenu"|"propose", par, parNom, le }] }
     Clé : rep-AAAA-MM-JJ-(k1|k2|rg) pour une répétition, dz-AAAA-MM-JJ-(k1|k2|general) pour un passage au dahira.
     Le dieuwrigne du kourel (reglages/kourels.dieuwrigne) et l'admin décident : ce qu'ils ajoutent est retenu.
     Un autre membre du Conservatoire propose : sa proposition attend que le dieuwrigne la retienne ou l'écarte. */
  if (parts[0] === "chants" && (parts.length > 2 || req.method !== "GET")) {
    const cle = parts[1] || "", info = await infoChantComplet(cle);
    if (!info || !nomValide(cle)) return json(res, 400, { code: "invalid_argument" });
    // Un membre simple propose un khassida pour un événement à venir de son kourel, et peut retirer sa propre proposition.
    if (!peut(sess, "suivi")) {
      const mm = (await stock.lireDoc("membres", sess.membre)) || {};
      const geste = parts[2] === "items" && ((!parts[3] && req.method === "POST") || (parts[3] && req.method === "DELETE"));
      if (!geste) return json(res, 403, { code: "invalid_argument", message: "Seul le dieuwrigne du kourel décide du programme." });
      if (!info.kourels.some((k) => mm[k]) || info.date < aujourdhui()) return json(res, 403, { code: "invalid_argument", message: "Vous pouvez proposer seulement pour un programme à venir de votre kourel." });
    }
    const decideur = await decideChant(sess, info);
    const docAvant = (await stock.lireDoc("chants", cle)) || {}, items = docAvant.items || [];
    /* Un programme d'avant la publication : ce que les membres voyaient reste publié ; un nouveau commence en brouillon. */
    let publie = "publie" in docAvant ? docAvant.publie : (items.some((x) => x.statut === "retenu")
      ? { items: items.filter((x) => x.statut === "retenu"), le: docAvant.majLe || Date.now(), par: docAvant.majPar || "" } : null);
    const moiNom = ((await stock.lireDoc("membres", sess.membre)) || {}).nom || sess.membre;
    const c = req.method === "POST" || req.method === "PATCH" ? await lireCorps(req) : {};
    const ere = (x) => String(x || "").trim().slice(0, 80);
    let message = "";
    if (parts[2] === "publier" && req.method === "POST") {
      /* Publier à tous les membres : la liste retenue devient celle que les membres voient. */
      if (!decideur) return json(res, 403, { code: "dieuwrigne", message: "Seul le dieuwrigne de ce kourel publie le programme." });
      publie = { items: items.filter((x) => x.statut === "retenu").map((x) => ({ id: x.id, khassida: x.khassida, titre: x.titre, ere: x.ere })), le: Date.now(), par: moiNom };
      message = "publie";
    } else if (parts[2] === "items" && !parts[3] && req.method === "POST") {
      if (items.length >= 30) return json(res, 400, { code: "plein", message: "Le programme est déjà bien rempli (30 khassidas au plus)." });
      const kh = c.khassida && nomValide(String(c.khassida)) ? await stock.lireDoc("khassidas", String(c.khassida)) : null;
      const titre = kh ? kh.titre : String(c.titre || "").trim().slice(0, 120);
      if (!titre) return json(res, 400, { code: "titre", message: "Choisissez un khassida ou écrivez son titre." });
      const simple = (t) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      const deja = items.filter((x) => kh ? x.khassida === String(c.khassida) : simple(x.titre) === simple(titre))[0];
      if (deja) return json(res, 409, { code: "doublon", message: deja.statut === "retenu" ? "Ce khassida est déjà au programme." : "Ce khassida est déjà proposé : le dieuwrigne va décider." });
      if (!decideur && items.filter((x) => x.statut === "propose" && x.par === sess.membre).length >= 3) return json(res, 429, { code: "trop", message: "Vous avez déjà 3 propositions en attente pour ce programme : attendez la décision du dieuwrigne." });
      items.push({ id: crypto.randomBytes(5).toString("hex"), khassida: kh ? String(c.khassida) : "", titre, ere: ere(c.ere !== undefined ? c.ere : kh && kh.ere),
        statut: decideur ? "retenu" : "propose", propose: !decideur, par: sess.membre, parNom: moiNom, le: Date.now() });
      message = decideur ? "ajoute" : "propose";
    } else if (parts[2] === "items" && parts[3]) {
      const i = items.findIndex((x) => x.id === parts[3]);
      if (i < 0) return json(res, 404, { code: "not_found", message: "Ce khassida n’est plus au programme." });
      const it = items[i], auteur = it.par === sess.membre && it.statut === "propose";
      if (req.method === "DELETE") {
        if (!decideur && !auteur) return json(res, 403, { code: "dieuwrigne", message: "Seul le dieuwrigne de ce kourel peut retirer un khassida du programme." });
        items.splice(i, 1);
      } else if (req.method === "PATCH") {
        if (c.statut !== undefined || c.deplacer !== undefined) {
          if (!decideur) return json(res, 403, { code: "dieuwrigne", message: "Seul le dieuwrigne de ce kourel décide du programme." });
          if (c.statut === "retenu") it.statut = "retenu";
          if (c.deplacer === "haut" || c.deplacer === "bas") {
            const ret = items.filter((x) => x.statut === "retenu"), j = ret.indexOf(it), k = c.deplacer === "haut" ? j - 1 : j + 1;
            if (j > -1 && k >= 0 && k < ret.length) { const a = items.indexOf(ret[k]); items[i] = ret[k]; items[a] = it; }
          }
        }
        if (c.ere !== undefined) {
          if (!decideur && !auteur) return json(res, 403, { code: "dieuwrigne", message: "Seul le dieuwrigne de ce kourel peut changer l’ère." });
          it.ere = ere(c.ere);
        }
      } else return json(res, 405, { code: "invalid_argument" });
    } else return json(res, 405, { code: "invalid_argument" });
    await stock.ecrireDoc("chants", cle, { items, publie, majLe: Date.now(), majPar: moiNom });
    prevenir("chants");
    if (message === "publie" && publie.items.length) annoncerProgramme(cle, info, publie.items, sess.membre, !!docAvant.publie).catch((e) => console.error(e));
    if (message === "propose") {
      const dw = (((await stock.lireDoc("reglages", "kourels")) || {}).dieuwrigne) || {};
      let cibles = [dw[kourelDecideur(info)]].filter(Boolean);
      if (!cibles.length) cibles = await admins();
      const jour = new Date(info.date + "T12:00:00").toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" });
      const it = items[items.length - 1];
      notifs.notifier(cibles.filter((x) => x !== sess.membre), { titre: "💡 Proposition pour le programme", texte: moiNom + " propose « " + it.titre + " » pour " + (info.sorte === "ev" ? "le programme de « " + info.titre + " »." : (info.sorte === "rep" ? "la répétition du " : "le dahira du ") + jour + "."), url: info.sorte === "rep" ? "/#seances" : info.sorte === "ev" ? "/#evenements/" + encodeURIComponent(cle.slice(3)) : "/#dahira" }).catch((e) => console.error(e));
    }
    return json(res, 200, { ok: true, decideur, message });
  }

  /* --- Audios des répétitions (voir plus haut : audiosSeances) ---
     POST   audios-seances/<séance>?duree=&titre=&khassida=   ajouter un audio (corps = le fichier) : Conservatoire, admin
     PATCH  audios-seances/<id>   { titre, khassida, epingle }   ·   DELETE audios-seances/<id>   (Conservatoire, admin)
     GET    audios-seances/fichier/<id>[?dl=1]   écouter ou télécharger (droits : audiosSeancesVisibles)
     GET    audios-seances/zip?seance=<id> | ?bientot=1 (admin : ceux effacés dans les 30 jours)
     GET    audios-seances/espace   place prise sur le disque du serveur (admin) */
  if (parts[0] === "audios-seances") {
    const [, a, b] = parts, q = new URL(req.url, "http://x").searchParams;
    if (a === "fichier" && req.method === "GET" && parts.length === 3) {
      const d = ID_AUDIO_SEANCE.test(b || "") ? await stock.lireDoc("audiosSeances", b) : null;
      if (!d) return json(res, 404, { code: "not_found", message: "Cet audio n’existe plus." });
      if (!(await audiosSeancesVisibles(sess, [{ id: b, data: d }])).length) return json(res, 403, { code: "invalid_argument", message: "Cet audio est réservé au kourel de la répétition." });
      const ext = String(d.fichier || "").split(".").pop();
      if (q.get("dl")) res.setHeader("Content-Disposition", dispo(nomAudioSeance(d) + "." + ext));
      return envoyerFichier(req, res, path.join(AUDIOS_SEANCES, d.fichier), TYPES_AUDIO[ext] || "application/octet-stream", "private, max-age=31536000, immutable");
    }
    if (a === "zip" && req.method === "GET" && parts.length === 2) {
      let docs = await stock.lireCollection("audiosSeances"), nomZip = "";
      if (q.get("seance")) {
        docs = docs.filter((d) => d.data.seance === q.get("seance"));
        nomZip = docs.length ? "Audios " + docs[0].data.date + " " + (NOMS_SEANCES[docs[0].data.type] || "") + ".zip" : "Audios.zip";
      } else if (q.get("bientot") && sess.admin) {
        const lim = limiteConservation(30);
        docs = docs.filter((d) => !d.data.epingle && d.data.date && d.data.date < lim);
        nomZip = "Audios des répétitions effacés bientôt (" + dateIso(new Date()) + ").zip";
      } else return json(res, 400, { code: "invalid_argument" });
      docs = (await audiosSeancesVisibles(sess, docs)).sort((x, y) => (x.data.date < y.data.date ? -1 : x.data.date > y.data.date ? 1 : (x.data.le || 0) - (y.data.le || 0)));
      if (!docs.length) return json(res, 404, { code: "vide", message: "Aucun audio à télécharger." });
      if (docs.reduce((n, d) => n + (d.data.taille || 0), 0) > 3.5e9) return json(res, 413, { code: "trop_gros", message: "Trop d’audios pour un seul fichier : téléchargez-les séance par séance." });
      const vus = new Set();
      const fichiers = docs.map((d) => {
        const base = nomAudioSeance(d.data), ext = String(d.data.fichier || "").split(".").pop();
        let nom = base, k = 2;
        while (vus.has(nom)) nom = base + " (" + k++ + ")";
        vus.add(nom);
        return { nom: nom + "." + ext, chemin: path.join(AUDIOS_SEANCES, d.data.fichier) };
      });
      return envoyerZip(res, nomZip, fichiers);
    }
    if (a === "espace" && req.method === "GET" && parts.length === 2) {
      if (!sess.admin) return json(res, 403, { code: "invalid_argument" });
      const [seancesT, tarisT] = await Promise.all([tailleDossier(AUDIOS_SEANCES), tailleDossier(AUDIOS)]);
      let disque = null;
      try { const st = await fsp.statfs(AUDIOS); disque = { total: st.blocks * st.bsize, libre: st.bavail * st.bsize }; } catch { /* inconnu */ }
      const lim = limiteConservation(30);
      const tous = await stock.lireCollection("audiosSeances");
      return json(res, 200, { copie: copie ? await copie.etat() : null, seances: seancesT, taris: tarisT, disque, epingles: tous.filter((d) => d.data.epingle).length,
        bientot: tous.filter((d) => !d.data.epingle && d.data.date && d.data.date < lim).length, conservationJours: 365 });
    }
    /* Commentaires (demande de l'utilisateur) : sur un audio, ou sur l'ensemble des audios d'une séance (audio vide).
       Tous ceux qui écoutent les audios de la séance les lisent et en écrivent ; chacun retire les siens, le Conservatoire et l'admin aussi.
       POST audios-seances/commentaires { seance, audio, texte } · DELETE audios-seances/commentaires/<id> */
    if (a === "commentaires") {
      const nomMoi = ((await stock.lireDoc("membres", sess.membre)) || {}).nom || sess.membre;
      if (req.method === "POST" && parts.length === 2) {
        const c = await lireCorps(req), sid = String(c.seance || ""), texte = String(c.texte || "").trim().slice(0, 1000);
        const s = nomValide(sid) ? await stock.lireDoc("seances", sid) : null;
        if (!s) return json(res, 404, { code: "not_found", message: "Cette séance n’existe plus." });
        if (texte.length < 2) return json(res, 400, { code: "court", message: "Écrivez votre commentaire." });
        const audio = String(c.audio || "");
        if (audio) { const ad = ID_AUDIO_SEANCE.test(audio) ? await stock.lireDoc("audiosSeances", audio) : null; if (!ad || ad.seance !== sid) return json(res, 404, { code: "not_found", message: "Cet audio n’existe plus." }); }
        if (!(await audiosSeancesVisibles(sess, [{ id: "x", data: { seance: sid, type: s.type } }])).length) return json(res, 403, { code: "invalid_argument", message: "Réservé au kourel de la répétition." });
        if (tropDenvois(sess.membre)) return json(res, 429, { code: "trop", message: "Trop d’envois rapprochés : réessayez dans une heure." });
        const id = Date.now().toString(36) + crypto.randomBytes(3).toString("hex");
        const le = Date.now();
        await stock.ecrireDoc("commentairesAudios", id, { seance: sid, type: s.type, audio, membre: sess.membre, nom: nomMoi, texte, le });
        prevenir("commentairesAudios");
        annoncerCommentaire(sid, audio, le);
        return json(res, 200, { ok: true, id });
      }
      if (req.method === "DELETE" && parts.length === 3 && nomValide(b || "")) {
        const d = await stock.lireDoc("commentairesAudios", b);
        if (!d) return json(res, 404, { code: "not_found" });
        if (d.membre !== sess.membre && !peut(sess, "suivi")) return json(res, 403, { code: "invalid_argument", message: "Seul son auteur peut retirer ce commentaire." });
        await stock.supprimerDoc("commentairesAudios", b);
        prevenir("commentairesAudios");
        return json(res, 200, { ok: true });
      }
      return json(res, 405, { code: "invalid_argument" });
    }
    if (!peut(sess, "suivi")) return json(res, 403, { code: "invalid_argument", message: "Seuls le Conservatoire et l’admin ajoutent les audios des répétitions." });
    const moiNom = ((await stock.lireDoc("membres", sess.membre)) || {}).nom || sess.membre;
    if (req.method === "POST" && parts.length === 2) {
      const s = nomValide(a || "") ? await stock.lireDoc("seances", a) : null;
      if (!s) return json(res, 404, { code: "not_found", message: "Cette séance n’existe plus." });
      // Le khassida (de la liste, ou son nom s'il n'y est pas encore) et son ère : obligatoires, vérifiés avant de recevoir le fichier.
      const khId = String(q.get("khassida") || ""), kh = khId && nomValide(khId) ? await stock.lireDoc("khassidas", khId) : null;
      const nomKh = kh ? kh.titre : String(q.get("nom") || "").trim().slice(0, 120), ere = String(q.get("ere") || "").trim().slice(0, 80) || (kh && kh.ere) || "";
      if (!nomKh) return json(res, 400, { code: "khassida", message: "Choisissez le khassida de l’audio (ou écrivez son nom)." });
      if (!ere) return json(res, 400, { code: "ere", message: "Indiquez l’ère du khassida." });
      if (tropDAudios(sess.membre)) return json(res, 429, { code: "rate_limited", message: "Beaucoup d’envois rapprochés : réessayez dans une heure." });
      const id = crypto.randomBytes(16).toString("hex");
      const au = await enregistrerAudioSeance(req, id);
      if (au.erreur) { if (au.coupe && (res.destroyed || req.destroyed)) return; return json(res, au.erreur, { code: au.code, message: au.message }); }
      const doc = { seance: a, date: s.date, type: s.type, khassida: kh ? khId : "", khTitre: nomKh, ere, titre: String(q.get("titre") || "").trim().slice(0, 120),
        duree: Math.min(DUREE_MAX_SEANCE, dureeDe(req)), taille: au.taille, fichier: au.fichier, par: sess.membre, parNom: moiNom, le: Date.now(), epingle: false };
      await stock.ecrireDoc("audiosSeances", id, doc);
      prevenir("audiosSeances");
      annoncerAudioSeance(a, id);
      return json(res, 200, { ok: true, id, audio: doc });
    }
    if (parts.length !== 2 || !ID_AUDIO_SEANCE.test(a || "")) return json(res, 400, { code: "invalid_argument" });
    const d = await stock.lireDoc("audiosSeances", a);
    if (!d) return json(res, 404, { code: "not_found", message: "Cet audio n’existe plus." });
    if (req.method === "PATCH") {
      const c = await lireCorps(req), maj = {};
      if (typeof c.khassida === "string" || typeof c.nom === "string") {
        const kh = c.khassida && nomValide(c.khassida) ? await stock.lireDoc("khassidas", c.khassida) : null;
        const nomKh = kh ? kh.titre : String(c.nom || "").trim().slice(0, 120);
        if (!nomKh) return json(res, 400, { code: "khassida", message: "Choisissez le khassida de l’audio (ou écrivez son nom)." });
        maj.khassida = kh ? c.khassida : ""; maj.khTitre = nomKh;
      }
      if (typeof c.ere === "string") {
        if (!c.ere.trim()) return json(res, 400, { code: "ere", message: "Indiquez l’ère du khassida." });
        maj.ere = c.ere.trim().slice(0, 80);
      }
      if (typeof c.titre === "string") maj.titre = c.titre.trim().slice(0, 120);
      if (typeof c.epingle === "boolean") { maj.epingle = c.epingle; maj.epinglePar = c.epingle ? moiNom : null; }
      await stock.fusionnerDoc("audiosSeances", a, maj);
      prevenir("audiosSeances");
      return json(res, 200, { ok: true });
    }
    if (req.method === "DELETE") { await supprimerAudioSeance(a, d); prevenir("audiosSeances"); return json(res, 200, { ok: true }); }
    return json(res, 405, { code: "invalid_argument" });
  }

  /* --- Disposition du kourel d'après la photo de l'utilisateur (pilote, 12 décembre 2026) : les places telles qu'il les a
     notées, pour que l'admin reprenne cette disposition depuis la page (rien n'est écrit sans lui). Gardées ici et pas dans la page
     publique : ce sont des noms de membres. Place 1 (le responsable) d'abord, dans le sens du cercle. --- */
  /* --- « Je préviens » (demande de l'utilisateur, 13 décembre 2026) : au lieu d'écrire dans le groupe WhatsApp, le membre prévient
     sur la plateforme qu'il sera en retard ou absent à une répétition à venir de son kourel. prevenances/{répétition~membre} =
     { rep, date, type, membre, nom, statut: retard | absence, motif, note, heure, le }. Seuls lui, le Conservatoire, la Discipline
     et l'admin le voient ; l'appel en tient compte. POST pour prévenir (ou changer), DELETE pour retirer. --- */
  /* --- Kourel général à la place du Kourel 1 ou 2 (demande de l'utilisateur, 14 décembre 2026) ---
     POST repetitions/<AAAA-MM-JJ>-<k1|k2>/remplacer { general: true|false, evenement }
     Le jeudi du Kourel 1 (ou le vendredi du Kourel 2) devient une répétition du Kourel général : même jour, même heure, même lieu.
     Ce n'est ni une annulation ni un déplacement : programmes/<date>-rg = { extra, remplace: "k1"|"k2", … } et la fiche du kourel
     reçoit { annulee: true, remplaceePar: "<date>-rg" } (elle disparaît des listes). Décident : l'admin et le dieuwrigne du kourel
     remplacé (le Kourel général reste dirigé par le dieuwrigne du Kourel 1). Les deux kourels sont prévenus une minute après ;
     un retour en arrière dans la minute ne prévient personne. */
  if (parts[0] === "repetitions" && parts[2] === "remplacer" && req.method === "POST") {
    const m = /^(\d{4}-\d{2}-\d{2})-(k1|k2)$/.exec(parts[1] || "");
    if (!m || m[1] < jourLocal()) return json(res, 400, { code: "invalid_argument", message: "Répétition inconnue ou passée." });
    if (!(await decideChant(sess, { k: m[2] }))) return json(res, 403, { code: "invalid_argument", message: "Réservé à l’admin et au dieuwrigne de ce kourel." });
    const kid = parts[1], gid = m[1] + "-rg", c = await lireCorps(req);
    const nom = ((await stock.lireDoc("membres", sess.membre)) || {}).nom || sess.membre;
    const r = await sousVerrou("programmes/" + m[1], async () => {
      const pk = (await stock.lireDoc("programmes", kid)) || {}, pg = await stock.lireDoc("programmes", gid);
      if (c.general) {
        if (pk.remplaceePar) return { ok: true };
        if (pk.annulee) return { code: 409, message: "Cette répétition est annulée : rétablissez-la d’abord." };
        if (pg && !pg.annulee && !pg.masquee) return { code: 409, message: "Il y a déjà une répétition du Kourel général ce jour-là." };
        const ev = typeof c.evenement === "string" && nomValide(c.evenement) ? c.evenement : (pk.evenement || "");
        // Le mot du rappel : celui déjà écrit pour le kourel, sinon aucun (le mot par défaut de la générale parle de la dernière répétition avant la prestation).
        await stock.ecrireDoc("programmes", gid, { horaire: pk.horaire || HORAIRES_REP[m[2]], lieu: pk.lieu || null, evenement: ev, extra: true, exceptionnelle: false, note: pk.note != null ? pk.note : "",
          remplace: m[2], remplacePar: sess.membre, remplaceParNom: nom, remplaceLe: Date.now() });
        await stock.ecrireDoc("programmes", kid, { ...pk, annulee: true, remplaceePar: gid, deplaceeVers: null });
        await deplacerPrevenances(kid, gid);
        return { ok: true, sorte: "general" };
      }
      if (!pk.remplaceePar) return { ok: true };
      if (pg && pg.remplace === m[2]) await stock.supprimerDoc("programmes", gid);
      const { remplaceePar, ...reste } = pk;
      await stock.ecrireDoc("programmes", kid, { ...reste, annulee: false });
      await deplacerPrevenances(gid, kid);
      return { ok: true, sorte: "retour" };
    });
    if (r.code) return json(res, r.code, { code: "conflit", message: r.message });
    prevenir("programmes");
    if (r.sorte) annoncerRemplacement(kid, r.sorte, sess.membre);
    return json(res, 200, { ok: true });
  }
  if (parts[0] === "prevenances" && req.method !== "GET") {
    const rid = parts[1] || "", m = /^(\d{4}-\d{2}-\d{2})-(k1|k2|rg)$/.exec(rid);
    if (!m || parts.length !== 2) return json(res, 400, { code: "invalid_argument" });
    if (m[1] < jourLocal()) return json(res, 400, { code: "passee", message: "Cette répétition est déjà passée." });
    const moiM = (await stock.lireDoc("membres", sess.membre)) || {};
    if (!(m[2] === "rg" ? (moiM.k1 || moiM.k2) : moiM[m[2]])) return json(res, 403, { code: "pas_concerne", message: "Cette répétition n’est pas celle de votre kourel." });
    const docId = rid + "~" + sess.membre;
    if (req.method === "DELETE") { await stock.supprimerDoc("prevenances", docId); prevenir("prevenances"); return json(res, 200, { ok: true }); }
    if (req.method !== "POST") return json(res, 405, { code: "invalid_argument" });
    const c = await lireCorps(req), statut = c.statut === "absence" ? "absence" : c.statut === "retard" ? "retard" : "";
    if (!statut) return json(res, 400, { code: "invalid_argument", message: "Retard ou absence ?" });
    const texte = (v, n) => String(v || "").trim().slice(0, n);
    await stock.ecrireDoc("prevenances", docId, { rep: rid, date: m[1], type: m[2], membre: sess.membre, nom: moiM.nom || "", statut,
      motif: texte(c.motif, 40), note: texte(c.note, 200), heure: statut === "retard" ? texte(c.heure, 20) : "", le: Date.now() });
    prevenir("prevenances");
    return json(res, 200, { ok: true });
  }

  if (parts[0] === "disposition-photo") {
    if (!sess.admin) return json(res, 403, { code: "invalid_argument" });
    return json(res, 200, { places: DISPOSITION_PHOTO[parts[1] || "general"] || [] });
  }

  /* --- Taris enregistrés (voir plus haut : taris/{séance~membre}) ---
     GET  taris/audio/<fichier>      écouter : le membre lui-même, le Conservatoire, l'admin
     POST taris/<séance>/envoi       le membre envoie son audio (corps = le fichier), ?duree=secondes
     POST taris/<dossier>/prise      le Conservatoire prend le Tari ({ liberer: true } pour le laisser)
     POST taris/<dossier>/vocal      le correcteur envoie sa réponse vocale (corps = le fichier), ?duree=secondes
     POST taris/<dossier>/verdict    { envoi, verdict: maitrise | retravailler, mot, vocal: { fichier, duree } }
     POST taris/<dossier>/message    après la réponse, le membre et le Conservatoire continuent l'échange (texte et/ou vocal) :
                                     { envoi, texte, vocal: { fichier, duree } } → envois[i].reponses (demande de l'utilisateur, 11 décembre 2026) */
  if (parts[0] === "taris" && (parts.length > 2 || req.method !== "GET")) {
    const [, a, b] = parts;
    if (a === "audio" && req.method === "GET" && parts.length === 3) {
      const m = FICHIER_AUDIO.exec(b || "");
      if (!m || !nomValide(b)) return json(res, 404, { code: "not_found" });
      if (!peut(sess, "suivi") && m[1] !== sess.membre) return json(res, 403, { code: "invalid_argument", message: "Cet audio ne vous appartient pas." });
      return envoyerFichier(req, res, path.join(AUDIOS, b), TYPES_AUDIO[m[2]], "private, max-age=31536000, immutable");
    }
    if (parts.length !== 3 || req.method !== "POST" || !nomValide(a || "")) return json(res, 405, { code: "invalid_argument" });
    const moiNom = ((await stock.lireDoc("membres", sess.membre)) || {}).nom || sess.membre;

    /* Tari libre (demande de l'utilisateur, 15 décembre 2026) : le membre choisit ce qu'il chante (un khassida du répertoire,
       entier ou quelques beuyites, ou un autre khassida par son titre) et l'envoie de lui-même pour être corrigé.
       taris/L…~membre = { seance: "L…", membre, type: "libre", libre: { khassida, titre, de, a, tout, note }, envois }.
       Pas d'échéance, aucun effet sur le dahira ni les sanctions ; une nouvelle version à tout moment, même après « maîtrisé ».
       Au plus 2 Taris libres en attente d'écoute par membre, pour le temps du Conservatoire. */
    if (b === "envoi" && /^L[0-9a-z]{6,30}$/.test(a)) {
      const lid = a, moi = sess.membre, docId = lid + "~" + moi, q = new URL(req.url, "http://x").searchParams;
      const attendEcoute = (d) => { const l = d.envois || [], e = l[l.length - 1]; return !!e && !e.verdict; };
      const existant = await stock.lireDoc("taris", docId);
      let libre = existant && existant.libre;
      if (!libre) {
        const kid = String(q.get("khassida") || ""), kh = kid && nomValide(kid) ? await stock.lireDoc("khassidas", kid) : null;
        const titre = kh ? (kh.titre || kid) : String(q.get("titre") || "").trim().slice(0, 80);
        if (!titre) return json(res, 400, { code: "titre", message: "Dites ce que vous chantez : choisissez un khassida ou écrivez son titre." });
        const num = (x) => { const v = parseInt(x, 10); return v > 0 && v < 1000 ? v : null; };
        let de = kh ? num(q.get("de")) : null, fin = kh ? num(q.get("a")) : null;
        if (de && fin && fin < de) [de, fin] = [fin, de];
        const tout = !!kh && (q.get("tout") === "1" || !de);
        libre = { khassida: kh ? kid : "", titre, de: tout ? null : de, a: tout ? null : (fin || de), tout, note: String(q.get("note") || "").trim().slice(0, 300) };
        const enCours = (await stock.lireCollection("taris")).filter((d) => d.data.libre && d.data.membre === moi && attendEcoute(d.data)).length;
        if (enCours >= 2) return json(res, 429, { code: "libres", message: "Vous avez déjà 2 Taris libres en attente d’écoute : attendez la réponse du Conservatoire avant d’en envoyer un autre." });
      }
      if (tropDAudios(moi)) return json(res, 429, { code: "rate_limited", message: "Beaucoup d’envois rapprochés : réessayez dans une heure." });
      const au = await enregistrerAudio(req, moi);
      if (au.erreur) { if (au.coupe && (res.destroyed || req.destroyed)) return; return json(res, au.erreur, { code: au.code, message: au.message }); }
      const fichier = au.fichier, taille = au.taille, duree = dureeDe(req);
      const r = await sousVerrou(docId, async () => {
        const d = (await stock.lireDoc("taris", docId)) || {};
        const envois = d.envois || [], dernier = envois[envois.length - 1], lb = d.libre || libre;
        let remplace = null;
        if (dernier && !dernier.verdict) {
          if (priseActive(dernier)) return { erreur: 409, code: "en_ecoute", message: (dernier.prise.nom || "Un membre du Conservatoire") + " écoute votre envoi en ce moment : attendez sa réponse avant d’en renvoyer un." };
          remplace = envois.pop();
        }
        if (envois.length >= 40) return { erreur: 400, code: "trop", message: "Trop d’envois pour ce Tari libre : commencez-en un nouveau." };
        const envoi = { id: crypto.randomBytes(5).toString("hex"), fichier, mime: TYPES_AUDIO[fichier.split(".").pop()], taille, duree, le: Date.now(),
          khassida: lb.khassida, titre: lb.titre, de: lb.de, a: lb.a, tout: lb.tout, consigne: lb.note, prise: null, verdict: null };
        envois.push(envoi);
        await stock.ecrireDoc("taris", docId, { seance: lid, membre: moi, date: d.date || jourLocal(), type: "libre", libre: lb, envois, majLe: Date.now() });
        return { envoi, remplace, libre: lb };
      });
      if (r.erreur) { await fsp.rm(path.join(AUDIOS, fichier), { force: true }); return json(res, r.erreur, { code: r.code, message: r.message }); }
      if (r.remplace && FICHIER_AUDIO.test(r.remplace.fichier || "")) await fsp.rm(path.join(AUDIOS, r.remplace.fichier), { force: true });
      prevenir("taris");
      if (!r.remplace) lecteursTaris(moi).then((l) => notifs.notifier(l, { titre: "🎧 Tari libre à écouter",
        texte: moiNom + " · " + r.libre.titre + (r.libre.note ? " : « " + r.libre.note.slice(0, 90) + " »" : ""), url: "/#taris" })).catch((e) => console.error(e));
      return json(res, 200, { ok: true, envoi: r.envoi, remplace: !!r.remplace });
    }

    if (b === "envoi") {
      const sid = a, moi = sess.membre, s = await stock.lireDoc("seances", sid);
      if (!s) return json(res, 404, { code: "not_found", message: "Cette séance n’existe plus." });
      if (!tariConcerneServeur(s, moi)) return json(res, 403, { code: "pas_concerne", message: "Ce Tari ne vous est pas demandé." });
      if (etatTariServeur(s, moi) === "maitrise") return json(res, 409, { code: "maitrise", message: "Ce Tari est déjà maîtrisé : rien à renvoyer." });
      if (tropDAudios(moi)) return json(res, 429, { code: "rate_limited", message: "Beaucoup d’envois rapprochés : réessayez dans une heure." });
      const au = await enregistrerAudio(req, moi);
      if (au.erreur) { if (au.coupe && (res.destroyed || req.destroyed)) return; return json(res, au.erreur, { code: au.code, message: au.message }); }
      const fichier = au.fichier, taille = au.taille, duree = dureeDe(req);
      const docId = sid + "~" + moi;
      const r = await sousVerrou(docId, async () => {
        const d = (await stock.lireDoc("taris", docId)) || {};
        const envois = d.envois || [], dernier = envois[envois.length - 1];
        let remplace = null;
        // Un envoi pas encore écouté est remplacé par le nouveau ; s'il est en cours d'écoute, on attend la réponse.
        if (dernier && !dernier.verdict) {
          if (priseActive(dernier)) return { erreur: 409, code: "en_ecoute", message: (dernier.prise.nom || "Un membre du Conservatoire") + " écoute votre envoi en ce moment : attendez sa réponse avant d’en renvoyer un." };
          remplace = envois.pop();
        }
        if (envois.length >= 40) return { erreur: 400, code: "trop", message: "Trop d’envois pour ce Tari : contactez le Conservatoire." };
        const td = s.tariDetail || {}, kh = td.khassida && nomValide(td.khassida) ? await stock.lireDoc("khassidas", td.khassida) : null;
        const envoi = { id: crypto.randomBytes(5).toString("hex"), fichier, mime: TYPES_AUDIO[fichier.split(".").pop()], taille, duree, le: Date.now(),
          khassida: td.khassida || "", titre: kh ? kh.titre : "", de: td.de || null, a: td.a || null, tout: !!td.tout, consigne: td.consigne || "", prise: null, verdict: null };
        envois.push(envoi);
        await stock.ecrireDoc("taris", docId, { seance: sid, membre: moi, date: s.date, type: s.type, envois, majLe: Date.now() });
        return { envoi, remplace };
      });
      if (r.erreur) { await fsp.rm(path.join(AUDIOS, fichier), { force: true }); return json(res, r.erreur, { code: r.code, message: r.message }); }
      if (r.remplace && FICHIER_AUDIO.test(r.remplace.fichier || "")) await fsp.rm(path.join(AUDIOS, r.remplace.fichier), { force: true });
      prevenir("taris");
      if (!r.remplace) lecteursTaris(moi).then((l) => notifs.notifier(l, { titre: "🎧 Tari à écouter", texte: moiNom + " a envoyé son Tari" + (r.envoi.titre ? " · " + r.envoi.titre : ""), url: "/#taris" })).catch((e) => console.error(e));
      return json(res, 200, { ok: true, envoi: r.envoi, remplace: !!r.remplace });
    }

    if (b === "vocal") {
      // Le Conservatoire (réponse ou échange) ; le membre lui-même, pour répondre par un vocal après la réponse.
      const d = await stock.lireDoc("taris", a);
      if (!d) return json(res, 404, { code: "not_found", message: "Ce Tari n’existe plus." });
      if (d.membre !== sess.membre && !peut(sess, "suivi")) return json(res, 403, { code: "invalid_argument", message: "Réservé au Conservatoire." });
      if (tropDAudios(sess.membre)) return json(res, 429, { code: "rate_limited", message: "Beaucoup d’envois rapprochés : réessayez dans une heure." });
      const au = await enregistrerAudio(req, d.membre);
      if (au.erreur) { if (au.coupe && (res.destroyed || req.destroyed)) return; return json(res, au.erreur, { code: au.code, message: au.message }); }
      return json(res, 200, { ok: true, fichier: au.fichier, duree: dureeDe(req) });
    }

    if (b === "message") {
      const d0 = await stock.lireDoc("taris", a), c = await lireCorps(req);
      if (!d0) return json(res, 404, { code: "not_found", message: "Ce Tari n’existe plus." });
      const proprio = d0.membre === sess.membre;
      if (!proprio && !peut(sess, "suivi")) return json(res, 403, { code: "invalid_argument", message: "Seuls le membre et le Conservatoire écrivent ici." });
      const txt = String(c.texte || "").trim().slice(0, 1000);
      let vocal = null;
      if (c.vocal && c.vocal.fichier) {
        const mv = FICHIER_AUDIO.exec(String(c.vocal.fichier));
        if (!mv || mv[1] !== d0.membre || !(await fsp.stat(path.join(AUDIOS, c.vocal.fichier)).catch(() => null))) return json(res, 400, { code: "vocal", message: "Le vocal n’a pas été reçu : réenregistrez-le." });
        vocal = { fichier: String(c.vocal.fichier), duree: Math.max(0, Math.min(3600, Number(c.vocal.duree) || 0)) };
      }
      if (!txt && !vocal) return json(res, 400, { code: "vide", message: "Écrivez un mot ou enregistrez un vocal." });
      const r = await sousVerrou(a, async () => {
        const d = await stock.lireDoc("taris", a), envois = (d && d.envois) || [], e = envois.filter((x) => x.id === c.envoi)[0];
        if (!e || !e.verdict) return { erreur: 409, code: "pas_de_reponse", message: "Cet envoi n’a pas encore reçu de réponse." };
        const l = e.reponses || [];
        if (l.length >= 60) return { erreur: 400, code: "trop", message: "Échange trop long : continuez de vive voix." };
        const m = { id: crypto.randomBytes(5).toString("hex"), par: sess.membre, parNom: moiNom, texte: txt, vocal, le: Date.now() };
        e.reponses = l.concat([m]);
        await stock.ecrireDoc("taris", a, { ...d, envois, majLe: Date.now() });
        return { d, e, m };
      });
      if (r.erreur) return json(res, r.erreur, { code: r.code, message: r.message });
      prevenir("taris");
      // Le membre répond : le correcteur est prévenu (sinon le Conservatoire) ; le Conservatoire répond : le membre est prévenu.
      const apercu = txt ? " : « " + txt.slice(0, 120) + " »" : " (vocal)";
      const dest = proprio ? (r.e.par && r.e.par !== sess.membre ? [r.e.par] : await lecteursTaris(sess.membre)) : [r.d.membre];
      notifs.notifier(dest, { titre: "💬 Tari" + (r.e.titre ? " · " + r.e.titre : ""), texte: moiNom + " a répondu" + apercu,
        url: "/#tari/" + encodeURIComponent(r.d.seance) + (proprio ? "/" + encodeURIComponent(r.d.membre) : "") }).catch((er) => console.error(er));
      return json(res, 200, { ok: true, message: r.m });
    }

    /* Réaction à un message de l'échange (demande de l'utilisateur, 15 décembre 2026) : 😂 ❤️ 🔥 🙏, une par personne et par
       message ; le même emoji la retire. cible : "e" (le Tari), "v" (la réponse du Conservatoire) ou l'id d'un message.
       L'auteur du message est prévenu la première fois que quelqu'un y réagit (pas à chaque changement). */
    if (b === "reaction") {
      const d0 = await stock.lireDoc("taris", a), c = await lireCorps(req);
      if (!d0) return json(res, 404, { code: "not_found", message: "Ce Tari n’existe plus." });
      const proprio = d0.membre === sess.membre;
      if (!proprio && !peut(sess, "suivi")) return json(res, 403, { code: "invalid_argument", message: "Seuls le membre et le Conservatoire réagissent ici." });
      const EMOJIS = ["😂", "❤️", "🔥", "🙏"], emoji = EMOJIS.includes(c.emoji) ? c.emoji : "", cible = String(c.cible || "");
      if (!emoji || !/^(e|v|[\w-]{1,40})$/.test(cible)) return json(res, 400, { code: "invalid_argument", message: "Réaction inconnue." });
      const r = await sousVerrou(a, async () => {
        const d = await stock.lireDoc("taris", a), envois = (d && d.envois) || [], e = envois.filter((x) => x.id === c.envoi)[0];
        if (!e) return { erreur: 404, code: "not_found", message: "Ce message n’existe plus." };
        const m = cible === "e" || cible === "v" ? null : (e.reponses || []).filter((x) => x.id === cible)[0];
        if ((cible === "v" && !e.verdict) || (cible !== "e" && cible !== "v" && !m)) return { erreur: 404, code: "not_found", message: "Ce message n’existe plus." };
        const auteur = cible === "e" ? d.membre : cible === "v" ? e.par : m.par;
        const reac = { ...(e.reactions || {}) }, l = { ...(reac[cible] || {}) }, avant = l[sess.membre] || "";
        if (avant === emoji) delete l[sess.membre]; else l[sess.membre] = emoji;
        if (Object.keys(l).length) reac[cible] = l; else delete reac[cible];
        e.reactions = reac;
        await stock.ecrireDoc("taris", a, { ...d, envois });
        return { d, e, auteur, premiere: !avant && !!l[sess.membre], emoji: l[sess.membre] || "" };
      });
      if (r.erreur) return json(res, r.erreur, { code: r.code, message: r.message });
      prevenir("taris");
      if (r.premiere && r.auteur && r.auteur !== sess.membre) {
        const quoi = cible === "e" ? "votre Tari" : cible === "v" ? "votre réponse" : "votre message";
        notifs.notifier([r.auteur], { titre: r.emoji + " Tari" + (r.e.titre ? " · " + r.e.titre : ""), texte: moiNom + " a réagi " + r.emoji + " à " + quoi + ".",
          url: "/#tari/" + encodeURIComponent(r.d.seance) + (r.auteur === r.d.membre ? "" : "/" + encodeURIComponent(r.d.membre)) }).catch((er) => console.error(er));
      }
      return json(res, 200, { ok: true, emoji: r.emoji });
    }

    if (b === "prise" || b === "verdict") {
      if (!peut(sess, "suivi")) return json(res, 403, { code: "invalid_argument", message: "Réservé au Conservatoire." });
      const docId = a, c = await lireCorps(req);
      if (b === "verdict" && !["maitrise", "retravailler"].includes(c.verdict)) return json(res, 400, { code: "invalid_argument" });
      // Vocal joint à la réponse : un fichier déjà reçu (route « vocal ») au nom de ce membre.
      let vocal = null;
      if (b === "verdict" && c.vocal && c.vocal.fichier) {
        const mv = FICHIER_AUDIO.exec(String(c.vocal.fichier));
        const membreDoc = String(a).split("~")[1];
        if (!mv || mv[1] !== membreDoc || !(await fsp.stat(path.join(AUDIOS, c.vocal.fichier)).catch(() => null))) return json(res, 400, { code: "vocal", message: "Le vocal n’a pas été reçu : réenregistrez-le." });
        vocal = { fichier: String(c.vocal.fichier), duree: Math.max(0, Math.min(3600, Number(c.vocal.duree) || 0)) };
      }
      const r = await sousVerrou(docId, async () => {
        const d = await stock.lireDoc("taris", docId);
        const envois = (d && d.envois) || [], e = envois[envois.length - 1];
        if (!e) return { erreur: 404, code: "not_found", message: "Aucun envoi pour ce Tari." };
        if (d.membre === sess.membre) return { erreur: 403, code: "soi", message: "Votre propre Tari est écouté par un autre membre du Conservatoire." };
        const autre = priseActive(e) && e.prise.par !== sess.membre ? e.prise : null;
        if (b === "prise") {
          if (c.liberer) { if (e.prise && (e.prise.par === sess.membre || sess.admin)) e.prise = null; }
          else {
            if (e.verdict) return { erreur: 409, code: "corrige", message: "Ce Tari a déjà reçu une réponse." };
            if (autre) return { erreur: 409, code: "pris", message: autre.nom + " écoute déjà ce Tari.", prise: autre };
            e.prise = { par: sess.membre, nom: moiNom, le: Date.now() };
          }
        } else {
          if (c.envoi && c.envoi !== e.id) return { erreur: 409, code: "nouvel_envoi", message: "Le membre vient d’envoyer une nouvelle version : écoutez-la d’abord." };
          if (autre) return { erreur: 409, code: "pris", message: autre.nom + " écoute ce Tari : c’est à lui de répondre." };
          if (e.vocal && (!vocal || vocal.fichier !== e.vocal.fichier)) fsp.rm(path.join(AUDIOS, e.vocal.fichier), { force: true }).catch(() => {});
          Object.assign(e, { verdict: c.verdict, mot: String(c.mot || "").trim().slice(0, 1000), vocal, par: sess.membre, parNom: moiNom, corrigeLe: Date.now(), prise: null });
        }
        await stock.ecrireDoc("taris", docId, { ...d, envois, majLe: Date.now() });
        return { d, e };
      });
      if (r.erreur) return json(res, r.erreur, { code: r.code, message: r.message, prise: r.prise });
      // La réponse met à jour l'état du Tari sur la séance (les mêmes champs que les boutons de la séance).
      if (b === "verdict" && await stock.lireDoc("seances", r.d.seance)) {
        const ok = c.verdict === "maitrise";
        await stock.fusionnerDoc("seances", r.d.seance, { tariEtat: { [r.d.membre]: ok ? "maitrise" : "recu" }, tariRecu: { [r.d.membre]: ok } });
        prevenir("seances");
      }
      prevenir("taris");
      if (b === "verdict") {
        const ok = c.verdict === "maitrise", mot = String(c.mot || "").trim();
        notifs.notifier([r.d.membre], { titre: ok ? "✓ Tari maîtrisé" : "↻ Tari à retravailler",
          texte: moiNom + " a écouté votre Tari" + (mot ? " : « " + mot.slice(0, 120) + " »" : "") + (vocal ? (mot ? " (et un vocal)" : " et vous a laissé un vocal") : "") + ".",
          url: "/#tari/" + encodeURIComponent(r.d.seance) }).catch((e) => console.error(e));
      }
      return json(res, 200, { ok: true, prise: r.e.prise || null });
    }
    return json(res, 405, { code: "invalid_argument" });
  }

  /* --- Lecture partagée (voir lectureComplete, annoncerLecture) --- */
  if (parts[0] === "lectures" && (parts.length > 1 || req.method !== "GET")) {
    const gere = peut(sess, "suivi");
    const moiNom = ((await stock.lireDoc("membres", sess.membre)) || {}).nom || sess.membre;
    const c = req.method === "POST" || req.method === "PATCH" ? await lireCorps(req).catch(() => ({})) : {};
    const texte = (x, n) => String(x == null ? "" : x).trim().slice(0, n);
    const refus = (code, message, statut) => json(res, statut || 400, { code, message });
    const datesOk = (debut, fin) => ISO_JOUR.test(debut) && ISO_JOUR.test(fin) && fin >= debut && (new Date(fin) - new Date(debut)) / 86400000 <= 120;
    if (parts.length === 1 && req.method === "POST") {
      if (!gere) return refus("invalid_argument", "Seuls le Conservatoire et l’admin lancent une lecture partagée.", 403);
      const titre = texte(c.titre, 80), debut = String(c.debut || ""), fin = String(c.fin || "");
      if (!titre) return refus("titre", "Donnez un nom à la lecture.");
      if (!datesOk(debut, fin)) return refus("dates", "Vérifiez les dates : la fin après le début, quatre mois au plus.");
      if (fin < jourLocal()) return refus("dates", "La date de fin est déjà passée.");
      const khs = [];
      for (const x of (Array.isArray(c.khassidas) ? c.khassidas : []).slice(0, 40)) { const k = await khassidaDeLecture(x); if (k) khs.push(k); }
      if (!khs.length) return refus("khassidas", "Ajoutez au moins un khassida.");
      if (khs.reduce((n, k) => n + k.parts.length, 0) > 300) return refus("trop", "300 parts au plus : réduisez le nombre de parts.");
      const id = debut + "-" + crypto.randomBytes(3).toString("hex");
      await stock.ecrireDoc("lectures", id, { titre, debut, fin, intention: texte(c.intention, 300), khassidas: khs,
        creePar: sess.membre, creeParNom: moiNom, creeLe: Date.now(), complet: false });
      prevenir("lectures");
      annoncerLecture(id, sess.membre);
      return json(res, 200, { ok: true, id });
    }
    const id = parts[1];
    if (!nomValide(id || "")) return refus("invalid_argument", "Lecture inconnue.");
    return avecVerrou(id, async () => {
      const L = await stock.lireDoc("lectures", id);
      if (!L) return refus("not_found", "Cette lecture n’existe plus.", 404);
      const t0 = jourLocal(), etaitComplete = lectureComplete(L);
      let confie = null;
      if (parts.length === 2 && req.method === "DELETE") {
        if (!gere) return refus("invalid_argument", "Seuls le Conservatoire et l’admin suppriment une lecture.", 403);
        await stock.supprimerDoc("lectures", id);
        prevenir("lectures");
        return json(res, 200, { ok: true });
      }
      if (parts.length === 2 && req.method === "PATCH") {
        if (!gere) return refus("invalid_argument", "Seuls le Conservatoire et l’admin modifient la lecture.", 403);
        const titre = c.titre !== undefined ? texte(c.titre, 80) : L.titre, debut = c.debut !== undefined ? String(c.debut) : L.debut, fin = c.fin !== undefined ? String(c.fin) : L.fin;
        if (!titre) return refus("titre", "Donnez un nom à la lecture.");
        if (!datesOk(debut, fin)) return refus("dates", "Vérifiez les dates : la fin après le début, quatre mois au plus.");
        Object.assign(L, { titre, debut, fin });
        if (c.intention !== undefined) L.intention = texte(c.intention, 300);
      } else if (parts[2] === "khassidas" && !parts[3] && req.method === "POST") {
        if (!gere) return refus("invalid_argument", "Seuls le Conservatoire et l’admin ajoutent un khassida.", 403);
        const k = await khassidaDeLecture(c);
        if (!k) return refus("titre", "Choisissez un khassida ou écrivez son titre.");
        if ((L.khassidas || []).length >= 40 || toutesLesParts(L).length + k.parts.length > 300) return refus("trop", "La lecture est déjà bien remplie (300 parts au plus).");
        L.khassidas = (L.khassidas || []).concat([k]);
      } else if (parts[2] === "khassidas" && parts[3] && req.method === "DELETE") {
        if (!gere) return refus("invalid_argument", "Seuls le Conservatoire et l’admin retirent un khassida.", 403);
        if (!(L.khassidas || []).some((k) => k.id === parts[3])) return refus("not_found", "Ce khassida n’est plus dans la lecture.", 404);
        L.khassidas = L.khassidas.filter((k) => k.id !== parts[3]);
        if (!L.khassidas.length) return refus("dernier", "Il faut au moins un khassida : supprimez plutôt la lecture.");
      } else if (parts[2] === "parts" && parts[3] && !parts[4] && req.method === "POST") {
        const x = toutesLesParts(L).find((y) => y.p.id === parts[3]);
        if (!x) return refus("not_found", "Cette part n’existe plus.", 404);
        const p = x.p, a = String(c.action || ""), mienne = p.pris === sess.membre, ouverte = t0 <= L.fin;
        if (!gere && !ouverte) return refus("terminee", "La lecture est terminée.", 403);
        if (a === "prendre") {
          if (p.pris && !mienne) return refus("prise", "Cette part vient d’être prise par " + (p.prisNom || "un autre membre") + ".", 409);
          const enCours = toutesLesParts(L).filter((y) => y.p.pris === sess.membre && !y.p.lu).length;
          if (!mienne && enCours >= 3) return refus("trop", "Vous avez déjà 3 parts à lire : lisez-en une avant d’en prendre une autre.", 429);
          Object.assign(p, { pris: sess.membre, prisNom: moiNom, prisLe: Date.now() });
        } else if (a === "laisser") {
          if (p.pris && !mienne && !gere) return refus("invalid_argument", "Seul celui qui l’a prise peut la laisser.", 403);
          if (p.lu && !gere) return refus("lue", "Cette part est déjà lue.");
          Object.assign(p, { pris: null, prisNom: "", prisLe: 0, lu: false, luLe: 0, luPar: "" });
        } else if (a === "lu" || a === "pasLu") {
          if (!mienne && !gere) return refus("invalid_argument", "Prenez d’abord cette part.", 403);
          if (!p.pris) return refus("libre", "Confiez d’abord cette part à quelqu’un.");
          if (a === "lu" && !gere && t0 < L.debut) return refus("pas_commencee", "La lecture commence le " + jourFr(L.debut) + " : vous pourrez la marquer lue à partir de ce jour.");
          Object.assign(p, a === "lu" ? { lu: true, luLe: Date.now(), luPar: sess.membre } : { lu: false, luLe: 0, luPar: "" });
        } else if (a === "confier") {
          if (!gere) return refus("invalid_argument", "Seuls le Conservatoire et l’admin confient une part.", 403);
          const mid = String(c.membre || ""), m = nomValide(mid) ? await stock.lireDoc("membres", mid) : null;
          if (!m || (m.statut || "actif") === "parti") return refus("membre", "Choisissez un membre.");
          if (p.pris !== mid) { Object.assign(p, { pris: mid, prisNom: m.nom || mid, prisLe: Date.now(), lu: false, luLe: 0, luPar: "" }); if (mid !== sess.membre) confie = { mid, quoi: libellePart(x.k, p) }; }
        } else return refus("invalid_argument", "Action inconnue.");
      } else return json(res, 405, { code: "invalid_argument" });
      L.complet = lectureComplete(L);
      if (L.complet && !etaitComplete) L.completLe = Date.now();
      await stock.ecrireDoc("lectures", id, L);
      prevenir("lectures");
      if (L.complet && !etaitComplete && !L.completAnnonce) annoncerLectureComplete(id);
      if (confie) notifs.notifier([confie.mid], { titre: "🌙 Une part vous est confiée", texte: (confie.quoi + " · " + L.titre).slice(0, 180), url: "/#lectures/" + id }).catch((e) => console.error(e));
      return json(res, 200, { ok: true });
    });
  }

  /* --- Comptes des membres (administrateur) --- */
  if (parts[0] === "comptes") {
    if (!sess.admin) return json(res, 403, { code: "invalid_argument", message: "Réservé à l’administrateur." });
    const [, membre, action] = parts;
    if (!membre && req.method === "GET") {
      const inv = await comptes.invitation();
      return json(res, 200, { comptes: await comptes.liste(), demandes: await comptes.demandes(), invitation: { lien: lienInscription(req, inv.code), creeLe: inv.creeLe },
        adresse: adresse(req), adressePublique: !!PUBLIC_URL });
    }
    if (membre === "_invitation" && req.method === "POST") {
      const inv = await comptes.nouvelleInvitation();
      return json(res, 200, { lien: lienInscription(req, inv.code), creeLe: inv.creeLe });
    }
    if (!nomValide(membre || "") || !(await stock.lireDoc("membres", membre))) return json(res, 404, { code: "not_found", message: "Membre introuvable." });
    if (action === "temporaire" && req.method === "POST") {
      const corps = await lireCorps(req);
      const r = await comptes.genererTemporaire(membre, corps.admin);
      return json(res, 200, { ...r, identifiant: membre, lien: adresse(req) + "/connexion.html?u=" + encodeURIComponent(membre) });
    }
    if (action === "valider" && req.method === "POST") {
      const r = await comptes.valider(membre);
      if (r.erreur) return json(res, 404, { code: "not_found", message: "Cette demande n’existe plus." });
      // Le numéro saisi par le membre est enregistré sur sa fiche.
      if (r.telephone) { await stock.fusionnerDoc("membres", membre, { telephone: r.telephone }); prevenir("membres"); }
      prevenir("_comptes");
      // Lien de connexion avec le numéro déjà rempli.
      return json(res, 200, { ok: true, telephone: r.telephone, lien: adresse(req) + "/connexion.html?u=" + encodeURIComponent(r.telephone || membre) });
    }
    if (action === "refuser" && req.method === "POST") { await comptes.refuser(membre); prevenir("_comptes"); return json(res, 200, { ok: true }); }
    if (action === "envoye" && req.method === "POST") { await comptes.marquerEnvoye(membre); return json(res, 200, { ok: true }); }
    if (action === "discipline" && req.method === "POST") {
      const r = await comptes.definirDiscipline(membre, !!(await lireCorps(req)).oui);
      if (!r.erreur) prevenir("_comptes");
      return r.erreur ? json(res, 400, { code: r.erreur, message: "Ce membre n’a pas encore d’accès." }) : json(res, 200, { ok: true });
    }
    if (action === "role" && req.method === "POST") {
      const r = await comptes.definirRole(membre, String((await lireCorps(req)).role || ""));
      if (!r.erreur) prevenir("_comptes");
      return r.erreur ? json(res, 400, { code: r.erreur, message: r.erreur === "dernier-admin" ? "Il faut garder au moins un administrateur." : r.erreur === "role" ? "Rôle inconnu." : "Ce membre n’a pas encore d’accès." }) : json(res, 200, { ok: true });
    }
    if (!action && req.method === "DELETE") {
      const r = await comptes.revoquer(membre);
      return r.erreur ? json(res, 400, { code: r.erreur, message: "Il faut garder au moins un administrateur." }) : json(res, 200, { ok: true });
    }
    return json(res, 405, { code: "invalid_argument" });
  }

  /* --- Documents --- */
  const [col, id] = parts;
  if (!col || !nomValide(col) || col.startsWith("_") || (id !== undefined && !nomValide(id)) || parts.length > 2) return json(res, 400, { code: "invalid_argument" });
  if (req.method === "GET") {
    if (!sess.admin && !LECTURE_MEMBRE.has(col)) return json(res, 403, { code: "invalid_argument" });
    let docs = id ? [{ id, data: await stock.lireDoc(col, id) }].filter((d) => d.data) : await stock.lireCollection(col);
    // Taris : un membre voit aussi qui a envoyé le sien dans les séances où il était (son kourel).
    const mesSeances = col === "taris" && !peut(sess, "suivi")
      ? new Set((await stock.lireCollection("seances")).filter((x) => (x.data.participants || []).includes(sess.membre)).map((x) => x.id)) : null;
    docs = filtrerPour(sess, col, docs, mesSeances);
    if (col === "khassidas") { const vis = await khassidasVisibles(sess); if (vis) docs = docs.filter((d) => vis.has(d.id)); }
    if (col === "audiosSeances" || col === "commentairesAudios") docs = await audiosSeancesVisibles(sess, docs);
    if (id) return docs[0] ? json(res, 200, docs[0]) : json(res, 404, { code: "not_found" });
    return json(res, 200, { docs });
  }
  // Les Taris enregistrés ne s'écrivent que par leurs routes (envoi, prise, verdict).
  if (col === "taris") return json(res, 403, { code: "invalid_argument", message: "Les Taris s’envoient depuis Mon espace." });
  if (col === "audiosSeances" || col === "commentairesAudios") return json(res, 403, { code: "invalid_argument", message: "Les audios et leurs commentaires s’ajoutent depuis la séance." });
  if (col === "lectures") return json(res, 403, { code: "invalid_argument", message: "La lecture partagée se gère depuis sa page." });
  const corps = req.method === "PUT" || req.method === "PATCH" ? await lireCorps(req) : null;
  // Conservatoire : il peut marquer un khassida « en répétition » (et seulement cela).
  const marqueRepetition = col === "khassidas" && req.method === "PATCH" && corps && Object.keys(corps).length > 0
    && Object.keys(corps).every((k) => ["enRepetition", "enRepetitionLe", "enRepetitionPar"].includes(k));
  let gesteDiscipline = false;
  if (col === "seances" && id && (req.method === "PATCH" || req.method === "PUT")) {
    const avantS = await stock.lireDoc("seances", id);
    const changeDisc = req.method === "PATCH" ? "discipline" in corps : JSON.stringify(corps.discipline || {}) !== JSON.stringify((avantS && avantS.discipline) || {});
    if (changeDisc && !(await peutSanctionner(sess, avantS || corps))) return json(res, 403, { code: "discipline", message: "Les sanctions sont notées par la commission de discipline, le dieuwrigne ou l’admin." });
    // Commission de discipline (même sans le rôle Conservatoire) : sanctions et retards prévenus seulement.
    gesteDiscipline = req.method === "PATCH" && Object.keys(corps).length > 0 && Object.keys(corps).every((k) => ["discipline", "retardsPrevenus"].includes(k))
      && (sess.discipline || ("discipline" in corps && await peutSanctionner(sess, avantS)));
  }
  /* Disposition du kourel (dispositions/general|k1|k2 : { ordre }) : tout le Conservatoire (dieuwrignes compris) et l'admin la changent
     (PERMISSION_COLLECTION, demande de l'utilisateur, 13 décembre 2026) ; l'auteur et la date sont notés par le serveur. */
  if (col === "dispositions" && (!/^(general|k1|k2)$/.test(id || "") || req.method === "PATCH")) return json(res, 400, { code: "invalid_argument" });
  const gesteDieuwrigne = !sess.admin && ((col === "programmes" && await gereRepetition(sess, id))
    || (col === "dispositions" && await decideChant(sess, { k: id === "k2" ? "k2" : "k1" })));
  if (!gesteDiscipline && !gesteDieuwrigne && !peut(sess, marqueRepetition ? "suivi" : PERMISSION_COLLECTION[col])) return json(res, 403, { code: "invalid_argument", message: "Vous n’avez pas le droit de modifier ceci." });
  if (col === "dispositions" && corps) {
    const ordre = [...new Set((Array.isArray(corps.ordre) ? corps.ordre : []).filter((x) => typeof x === "string" && (nomValide(x) || /^\?[^<>"&]{1,60}$/.test(x))))].slice(0, 200);
    const nom = ((await stock.lireDoc("membres", sess.membre)) || {}).nom || "";
    for (const k of Object.keys(corps)) delete corps[k];
    Object.assign(corps, { ordre, majLe: Date.now(), majPar: sess.membre, majParNom: nom });
  }
  // Conservatoire : il crée une séance et fait l'appel, mais seul l'administrateur la supprime
  // ou change ce qui la définit (date, répétition, horaire), même en cas d'erreur.
  if (col === "seances" && !sess.admin) {
    const avant = id ? await stock.lireDoc("seances", id) : null;
    const PROTEGES = ["date", "type", "horaire", "creeLe"];
    const different = (k) => JSON.stringify(corps[k]) !== JSON.stringify(avant[k]);
    // Tari demandé hors répétition (tariSeul) : le Conservatoire peut l'annuler tant que personne n'a rien envoyé.
    const tariSeulVide = req.method === "DELETE" && avant && avant.tariSeul
      && !(await stock.lireCollection("taris")).some((t) => t.data.seance === id && (t.data.envois || []).length);
    const refuse = (req.method === "DELETE" && !tariSeulVide)
      || (avant && req.method === "PUT" && PROTEGES.some(different))
      || (avant && req.method === "PATCH" && PROTEGES.some((k) => k in corps && different(k)));
    if (refuse) return json(res, 403, { code: "admin_seance", message: "Seul l’administrateur peut modifier ou supprimer une séance. Contactez-le si c’est une erreur." });
  }
  const avantSeance = col === "seances" && req.method !== "DELETE" ? await stock.lireDoc("seances", id) : null;
  const avantMembre = col === "membres" && id && req.method !== "DELETE" ? await stock.lireDoc("membres", id) : null;
  const avantProg = col === "programmes" && id ? await stock.lireDoc("programmes", id) : undefined;
  const apresProg = async () => { if (col === "programmes" && id) apresProgramme(id, avantProg, await stock.lireDoc("programmes", id), sess.membre); };
  const avantEv = col === "evenementsDahira" && id ? await stock.lireDoc("evenementsDahira", id) : undefined;
  const apresEv = async () => { if (col === "evenementsDahira" && id) apresEvenement(id, avantEv, await stock.lireDoc("evenementsDahira", id), sess.membre); };
  const apresSeance = async () => { if (col !== "seances") return; planifierTari(id, avantSeance); planifierSanctions(id, avantSeance, await stock.lireDoc("seances", id)); };
  // Nouveau khassida ajouté depuis Réglages : daté, puis annoncé aux membres.
  const nouveauKh = col === "khassidas" && req.method === "PUT" && id && !(await stock.lireDoc("khassidas", id));
  if (nouveauKh) corps.ajouteLe = Date.now();
  if (req.method === "PUT") { await stock.ecrireDoc(col, id, corps); prevenir(col); await apresMembre(col, id, avantMembre); await apresSeance(); await apresProg(); await apresEv(); if (nouveauKh) annoncerKhassida(id, sess.membre); return json(res, 200, { ok: true }); }
  if (req.method === "PATCH") {
    if (!(await stock.fusionnerDoc(col, id, corps))) return json(res, 404, { code: "not_found" });
    prevenir(col); await apresMembre(col, id, avantMembre); await apresSeance(); await apresProg(); await apresEv(); return json(res, 200, { ok: true });
  }
  if (req.method === "DELETE") {
    await stock.supprimerDoc(col, id); prevenir(col); await apresProg(); await apresEv();
    // Séance supprimée (admin) : ses audios partent avec elle.
    if (col === "seances") {
      let n = 0;
      for (const d of await stock.lireCollection("audiosSeances")) if (d.data.seance === id) { await supprimerAudioSeance(d.id, d.data); n++; }
      for (const c of await stock.lireCollection("commentairesAudios")) if (c.data.seance === id) { await stock.supprimerDoc("commentairesAudios", c.id); n++; }
      if (n) { prevenir("audiosSeances"); prevenir("commentairesAudios"); }
    }
    return json(res, 200, { ok: true });
  }
  return json(res, 405, { code: "invalid_argument" });
}

// Icône d'onglet, écran d'accueil du téléphone et couleur de la barre du navigateur.
const ICONES = '<link rel="icon" href="/marque/favicon.ico" sizes="any"><link rel="icon" type="image/png" href="/marque/favicon-96.png" sizes="96x96">' +
  '<link rel="apple-touch-icon" href="/marque/apple-touch-icon.png"><link rel="manifest" href="/marque/site.webmanifest">' +
  '<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)"><meta name="theme-color" content="#161b19" media="(prefers-color-scheme: dark)">' +
  '<meta name="apple-mobile-web-app-title" content="Conservatoire">';

async function fichier(req, res, urlPath, sess) {
  let rel = decodeURIComponent(urlPath);
  if (rel.endsWith("/")) rel += "index.html";
  // Lien court à partager dans le groupe : /inscription?c=CODE
  if (rel === "/inscription") {
    const c = new URL(req.url, "http://x").searchParams.get("c") || "";
    res.writeHead(302, { Location: "/connexion.html?inscription=" + encodeURIComponent(c), "Cache-Control": "no-store" });
    return res.end();
  }
  // Connexion obligatoire pour tout le reste (pages, audio, images).
  if (rel === "/favicon.ico") rel = "/marque/favicon.ico";
  if (!estPublic(rel) && (!sess || sess.temporaire)) {
    if (rel.endsWith(".html")) {
      const dest = "/connexion.html" + (sess ? "?changer=1" : "");
      res.writeHead(302, { Location: dest, "Cache-Control": "no-store" });
      return res.end();
    }
    res.writeHead(401, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Connexion nécessaire");
  }
  // Page, audio et manuscrit d'un khassida qui ne concerne pas ce membre : refusés aussi.
  const dossierKh = /^\/khassidas\/([\w-]+)\//.exec(rel);
  if (dossierKh && sess && !peut(sess, "suivi")) {
    const fiche = await fsp.readFile(path.join(PLATEFORME, "khassidas", dossierKh[1], "fiche.json"), "utf8").then(JSON.parse, () => null);
    const vis = fiche && fiche.id ? await khassidasVisibles(sess) : null;
    if (vis && !vis.has(fiche.id)) { res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" }); return res.end("Ce khassida est réservé à un autre kourel."); }
  }
  const cible = path.resolve(PLATEFORME, "." + rel);
  if (!cible.startsWith(PLATEFORME + path.sep)) { res.writeHead(403); return res.end(); }
  let st;
  try { st = await fsp.stat(cible); } catch { res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }); return res.end("Introuvable"); }
  if (st.isDirectory()) { res.writeHead(302, { Location: urlPath.replace(/\/?$/, "/") }); return res.end(); }
  const type = TYPES[path.extname(cible).toLowerCase()] || "application/octet-stream";
  // Page principale : on ajoute l'adaptateur avant tout le reste.
  if (cible === path.join(PLATEFORME, "index.html")) {
    return envoyerTexte(req, res, cible + "|" + st.mtimeMs + "|" + st.size, () => '<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">' + ICONES + '<script src="/local/claude-local.js"></script></head><body>' + fs.readFileSync(cible, "utf8") + "</body></html>", type, "private, no-cache");
  }
  const cache = rel.startsWith("/marque/") ? "public, max-age=604800" : "no-cache";
  /* Textes (pages des khassidas, scripts, styles) : compressés et revalidés ; audios et images : tels quels, avec les plages. */
  if (TYPES_TEXTE.test(type) && !req.headers.range && st.size < 8 * 1024 * 1024) {
    return envoyerTexte(req, res, cible + "|" + st.mtimeMs + "|" + st.size, () => fs.readFileSync(cible), type, cache);
  }
  return envoyerFichier(req, res, cible, type, cache);
}

/* Copie de secours : on regarde toutes les 5 minutes si quelque chose a changé (lecture sur le VPS seulement) ; une copie par heure au plus. */
async function copierVersSecours() {
  if (pause.active) return;
  const r = await copie.copier();
  if (r.fait) console.log("Copie de secours faite : " + r.total + " documents.");
  if (r.erreur && r.premiere) console.error("Copie de secours impossible, nouvel essai chaque heure : " + r.erreur);
  if (await copie.alerteAEnvoyer()) await notifs.notifier(await admins(), { titre: "💾 Copie de secours en retard",
    texte: "Les données n’ont pas pu être copiées chez Neon depuis plus d’un jour. La plateforme fonctionne normalement.", url: "/#reglages/sauvegarde" });
}
if (copie) setInterval(() => copierVersSecours().catch((e) => console.error("Copie de secours : " + e.message)), Number(process.env.DELAI_COPIE || 5 * 60000));

traiter = async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    const sess = await comptes.session(lireCookie(req, COOKIE));
    if (url.pathname.startsWith("/api/")) return await api(req, res, url.pathname.slice(5).split("/").filter(Boolean), sess);
    return await fichier(req, res, url.pathname, sess);
  } catch (e) {
    console.error(e);
    // Est-ce la base qui ne répond plus ? Si oui, page de pause pour tous jusqu'à son retour.
    const baseVaBien = await pause.controler(verifierBase);
    if (res.headersSent) return res.end();
    if (!baseVaBien) return pause.repondre(req, res);
    json(res, 500, { code: "erreur", message: "Erreur du serveur." });
  }
};
pause.sortir();
console.log("Plateforme du Conservatoire : http://localhost:" + PORT);
console.log("Données : " + stock.nom);
console.log("Audios des Taris : " + AUDIOS + (ffmpegDispo ? " (convertis en m4a avec ffmpeg)" : " (sans ffmpeg : gardés tels quels)"));
console.log("Audios des répétitions : " + AUDIOS_SEANCES + " (gardés 1 an, sauf les épinglés)");
comptes.aucunCompte().then((aucun) => {
  if (!aucun) return;
  console.log("\nAucun compte pour l’instant. Créez le premier administrateur :");
  console.log('  npm run admin -- "Prénom Nom"\n');
}).catch((e) => console.error(e));
