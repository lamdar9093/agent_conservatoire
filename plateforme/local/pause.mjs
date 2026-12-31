// Pause de la plateforme : quand la base de données ne répond pas (quota mensuel de Neon atteint, panne…),
// les membres voient une belle page (pause.html) au lieu d'une erreur, et tout revient seul dès que la base répond.
// Ce module ne touche jamais à la base et ne dépend pas du reste du serveur : il répond même pendant le démarrage.
import fs from "node:fs";
import path from "node:path";

const MESSAGE = "La plateforme fait une courte pause. Vos données sont bien gardées : réessayez dans un moment.";
const TYPES = { ".webp": "image/webp", ".png": "image/png", ".ico": "image/x-icon", ".webmanifest": "application/manifest+json; charset=utf-8", ".js": "text/javascript; charset=utf-8" };

/* dossier : plateforme/ ; delai : temps entre deux essais de la base (millisecondes). */
export function creerPause(dossier, delai) {
  const page = fs.readFileSync(path.join(dossier, "pause.html"));
  let active = false, minuteur = null;

  function entrer(e) {
    if (!active) console.error("Base de données indisponible, page de pause affichée (nouvel essai toutes les " + Math.round(delai / 1000) + " s) : " + (e && e.message));
    active = true;
  }
  function sortir() {
    if (active) console.log("La base de données répond : la plateforme est de retour.");
    active = false;
  }

  /* Réponse à toute demande pendant la pause. */
  function repondre(req, res) {
    req.resume(); // un envoi en cours (audio…) est lu jusqu'au bout : l'appli reçoit bien le message
    const chemin = req.url.split("?")[0], entetes = { "Cache-Control": "no-store", "Retry-After": "60" };
    // Logo, icônes et service worker : nécessaires à la page de pause.
    const public_ = chemin === "/favicon.ico" ? "/marque/favicon.ico" : chemin;
    if (public_ === "/sw.js" || /^\/marque\/[\w-][\w.-]*$/.test(public_)) {
      return fs.readFile(path.join(dossier, public_), (e, corps) => {
        if (e) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { "Content-Type": TYPES[path.extname(public_)] || "application/octet-stream", "Cache-Control": public_ === "/sw.js" ? "no-cache" : "public, max-age=604800" });
        res.end(corps);
      });
    }
    // Mises à jour en direct : l'appli déjà ouverte se reconnecte d'elle-même toutes les minutes (une erreur l'arrêterait pour de bon).
    if (chemin === "/api/evenements") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
      return res.end("retry: 60000\n\n");
    }
    if (chemin.startsWith("/api/")) {
      res.writeHead(503, { ...entetes, "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ code: "pause", message: MESSAGE }));
    }
    const estPage = !path.extname(chemin) || chemin.endsWith(".html");
    res.writeHead(503, { ...entetes, "Content-Type": estPage ? "text/html; charset=utf-8" : "text/plain; charset=utf-8" });
    res.end(req.method === "HEAD" ? undefined : estPage ? page : MESSAGE);
  }

  /* Au démarrage : recommence jusqu'à ce que la base réponde. verifier() (facultatif) dit si la base va bien :
     dans ce cas l'erreur vient d'ailleurs, et on la laisse remonter. */
  async function insister(faire, verifier) {
    for (;;) {
      try { return await faire(); }
      catch (e) {
        if (verifier && await verifier().then(() => true, () => false)) throw e;
        entrer(e);
        await new Promise((ok) => setTimeout(ok, delai));
      }
    }
  }

  /* En marche, après une erreur : si la base ne répond plus, on passe en pause et on la réessaie jusqu'à son retour. */
  let controle = null;
  function controler(verifier) {
    if (active) return Promise.resolve(false);
    if (!controle) {
      controle = verifier().then(() => true, (e) => {
        entrer(e);
        const essayer = () => { minuteur = setTimeout(() => verifier().then(sortir, essayer), delai); };
        clearTimeout(minuteur); essayer();
        return false;
      }).finally(() => { controle = null; });
    }
    return controle;
  }

  return { get active() { return active; }, repondre, insister, controler, sortir };
}
