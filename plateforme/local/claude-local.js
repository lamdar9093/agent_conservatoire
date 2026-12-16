/* Adaptateur local : remplace window.claude (base de claude.ai) par le serveur local.
   Mêmes fonctions que celles utilisées par index.html :
   - use("db")   : collection(nom).onSnapshot(cb, erreur), doc("col/id").set / update / delete
   - use("user") : canEdit(), compte(), deconnexion()
   - use("downloads") : save({ filename, data })
   - use("comptes") : accès des membres (administrateur) : liste, temporaire, envoye, role, revoquer,
     valider / refuser (demandes d'inscription), invitation (nouveau lien d'inscription)
   - use("messages"), use("programme") : boîte à idées et support, programme de chant
   - use("taris") : Taris enregistrés (envoyer l'audio avec sa progression, prendre, laisser, répondre)
   - use("notifs") : notifications sur le téléphone (clé, abonnement de l'appareil, essai)
   - use("audiosSeances") : audios des répétitions rangés dans chaque séance (ajouter, renommer, épingler, retirer, place sur le disque)
   - use("lectures") : lecture partagée (Ramadan, Magal…) : lancer, modifier, prendre une part, la marquer lue, confier
   Chargé automatiquement par plateforme/local/serveur.mjs ; index.html n'est pas modifié. */
(function () {
  "use strict";
  var ecoutes = {}; // collection -> [{ cb, err }]

  function appel(methode, chemin, corps) {
    return fetch("/api/" + chemin, {
      method: methode,
      headers: corps ? { "Content-Type": "application/json" } : {},
      body: corps ? JSON.stringify(corps) : undefined,
      cache: "no-store",
      credentials: "same-origin"
    }).then(function (r) {
      if (r.status === 401 && chemin !== "moi") { location.href = "/connexion.html"; return new Promise(function () {}); }
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) { var e = new Error(j.message || "Erreur " + r.status); e.code = j.code || "unavailable"; throw e; }
        return j;
      });
    });
  }
  function instantane(docs) {
    return { docs: docs.map(function (d) { return { id: d.id, data: function () { return d.data; } }; }) };
  }
  function rafraichir(col) {
    var l = ecoutes[col];
    if (!l || !l.length) return;
    appel("GET", encodeURIComponent(col)).then(function (r) {
      var snap = instantane(r.docs || []);
      l.forEach(function (x) { try { x.cb(snap); } catch (e) { console.error(e); } });
    }, function (e) { l.forEach(function (x) { if (x.err) x.err(e); }); });
  }

  /* Mises à jour en direct : le serveur signale chaque collection modifiée. */
  try {
    var es = new EventSource("/api/evenements");
    es.onmessage = function (ev) {
      try {
        var col = JSON.parse(ev.data).collection;
        // Comptes et demandes d'accès : la page administrateur se met à jour d'elle-même.
        if (col === "_comptes") window.dispatchEvent(new Event("conservatoire-comptes"));
        else if (col === "_idees" || col === "_support" || col === "_signalements") window.dispatchEvent(new Event("conservatoire-messages"));
        else rafraichir(col);
      } catch (e) { /* message ignoré */ }
    };
  } catch (e) { /* sans EventSource : pas de mise à jour en direct */ }

  /* Actualiser tout ce qui est affiché (retour dans l'appli, « tirer pour actualiser ») sans recharger la page. */
  window.addEventListener("conservatoire-actualiser", function () {
    Object.keys(ecoutes).forEach(rafraichir);
    window.dispatchEvent(new Event("conservatoire-comptes"));
    window.dispatchEvent(new Event("conservatoire-messages"));
  });

  function chemin(p) {
    var parts = String(p).split("/");
    if (parts.length !== 2) throw new Error("Chemin de document attendu : collection/id");
    return encodeURIComponent(parts[0]) + "/" + encodeURIComponent(parts[1]);
  }
  function apres(p) { var col = String(p).split("/")[0]; return function (r) { rafraichir(col); return r; }; }

  var db = Object.freeze({
    collection: function (nom) {
      return {
        onSnapshot: function (cb, err) {
          (ecoutes[nom] = ecoutes[nom] || []).push({ cb: cb, err: err });
          rafraichir(nom);
          return function () { ecoutes[nom] = (ecoutes[nom] || []).filter(function (x) { return x.cb !== cb; }); };
        }
      };
    },
    doc: function (p) {
      return {
        get: function () { return appel("GET", chemin(p)).then(function (r) { return { id: r.id, exists: true, data: function () { return r.data; } }; }); },
        set: function (data) { return appel("PUT", chemin(p), data).then(apres(p)); },
        update: function (data) { return appel("PATCH", chemin(p), data).then(apres(p)); },
        delete: function () { return appel("DELETE", chemin(p)).then(apres(p)); }
      };
    }
  });

  var moiPromesse = null;
  function moi() {
    if (!moiPromesse) moiPromesse = appel("GET", "moi").then(function (r) { return r || {}; }, function () { return {}; });
    return moiPromesse;
  }
  function admin() { return moi().then(function (r) { return !!r.admin; }); }
  var user = Object.freeze({
    canEdit: admin,
    isOwner: admin,
    can: function () { return admin(); },
    /* Compte connecté : { membre, nom, admin, role } (role : membre, conservatoire ou admin) */
    compte: function () { return moi().then(function (r) { return r.connecte ? { membre: r.membre, nom: r.nom, admin: !!r.admin, discipline: !!r.discipline, role: r.role || (r.admin ? "admin" : "membre"), tourVu: !!r.tourVu, vu: r.vu || [] } : null; }); },
    /* Visite guidée vue : enregistrée sur le compte. */
    tourVu: function () { return appel("POST", "moi/tour", {}); },
    /* Nouveauté vue (bulle affichée une seule fois) */
    vu: function (cle) { return appel("POST", "moi/vu", { cle: cle }); },
    deconnexion: function () { return appel("POST", "deconnexion").then(function () { location.href = "/connexion.html"; }); }
  });

  var comptes = Object.freeze({
    liste: function () { return appel("GET", "comptes"); },
    temporaire: function (id, opts) { return appel("POST", "comptes/" + encodeURIComponent(id) + "/temporaire", opts || {}); },
    envoye: function (id) { return appel("POST", "comptes/" + encodeURIComponent(id) + "/envoye", {}); },
    role: function (id, role) { return appel("POST", "comptes/" + encodeURIComponent(id) + "/role", { role: role }); },
    discipline: function (id, oui) { return appel("POST", "comptes/" + encodeURIComponent(id) + "/discipline", { oui: !!oui }); },
    revoquer: function (id) { return appel("DELETE", "comptes/" + encodeURIComponent(id)); },
    valider: function (id) { return appel("POST", "comptes/" + encodeURIComponent(id) + "/valider", {}); },
    refuser: function (id) { return appel("POST", "comptes/" + encodeURIComponent(id) + "/refuser", {}); },
    invitation: function () { return appel("POST", "comptes/_invitation", {}); }
  });

  var downloads = Object.freeze({
    save: function (req) {
      var blob = req.data instanceof Blob ? req.data : new Blob([req.data]);
      var a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = req.filename;
      document.body.appendChild(a);
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
      return Promise.resolve({ status: "saved" });
    }
  });

  /* Boîte à idées et support (voir serveur.mjs) */
  var messages = Object.freeze({
    liste: function (type, ids) { return appel("GET", type + (ids && ids.length ? "?ids=" + ids.join(",") : "")); },
    envoyer: function (type, data) { return appel("POST", type, data); },
    maj: function (type, id, data) { return appel("PATCH", type + "/" + encodeURIComponent(id), data); },
    retirer: function (type, id) { return appel("DELETE", type + "/" + encodeURIComponent(id)); },
    /* Échange écrit sur un signalement (le Conservatoire demande une précision, l'auteur répond). */
    message: function (type, id, data) { return appel("POST", type + "/" + encodeURIComponent(id) + "/message", data); }
  });

  /* Programme de chant des répétitions et dahiras (voir serveur.mjs : le dieuwrigne décide, le Conservatoire propose) */
  var programme = Object.freeze({
    ajouter: function (cle, data) { return appel("POST", "chants/" + encodeURIComponent(cle) + "/items", data); },
    maj: function (cle, id, data) { return appel("PATCH", "chants/" + encodeURIComponent(cle) + "/items/" + encodeURIComponent(id), data); },
    retirer: function (cle, id) { return appel("DELETE", "chants/" + encodeURIComponent(cle) + "/items/" + encodeURIComponent(id)); },
    publier: function (cle) { return appel("POST", "chants/" + encodeURIComponent(cle) + "/publier", {}); }
  });

  /* Taris enregistrés sur la plateforme (voir serveur.mjs) : le membre envoie son audio, le Conservatoire le prend et répond. */
  function erreurEnvoi(x) {
    var j = {};
    try { j = JSON.parse(x.responseText || "{}"); } catch (e) { /* réponse vide */ }
    var er = new Error(j.message || (x.status ? "Erreur " + x.status : "Connexion perdue pendant l’envoi : vérifiez votre connexion et réessayez."));
    er.code = j.code || (x.status ? "erreur" : "reseau");
    return er;
  }
  /* Envoi d'un audio tel quel, avec la progression (fraction de 0 à 1). extra : autres paramètres de l'adresse ; col : collection à rafraîchir. */
  function envoiAudio(url, fichier, opts, extra, col) {
    opts = opts || {};
    var qs = "?duree=" + encodeURIComponent(opts.duree || "");
    Object.keys(extra || {}).forEach(function (k) { qs += "&" + k + "=" + encodeURIComponent(extra[k] == null ? "" : extra[k]); });
    return new Promise(function (ok, ko) {
      var x = new XMLHttpRequest();
      x.open("POST", url + qs);
      x.setRequestHeader("Content-Type", fichier.type || "application/octet-stream");
      if (x.upload && opts.progres) x.upload.onprogress = function (e) { if (e.lengthComputable) opts.progres(e.loaded / e.total); };
      x.onload = function () {
        if (x.status === 401) { location.href = "/connexion.html"; return; }
        if (x.status >= 200 && x.status < 300) { var j = {}; try { j = JSON.parse(x.responseText); } catch (e) { /* vide */ } rafraichir(col || "taris"); ok(j); }
        else ko(erreurEnvoi(x));
      };
      x.onerror = function () { ko(erreurEnvoi(x)); };
      x.send(fichier);
    });
  }

  var taris = Object.freeze({
    /* opts.extra : pour le premier envoi d'un Tari libre, ce que le membre chante ({ khassida, titre, de, a, tout, note }). */
    envoyer: function (seance, fichier, opts) { return envoiAudio("/api/taris/" + encodeURIComponent(seance) + "/envoi", fichier, opts, opts && opts.extra); },
    /* Réponse vocale du correcteur : renvoie { fichier, duree }, à joindre ensuite à repondre(). */
    vocal: function (dossier, fichier, opts) { return envoiAudio("/api/taris/" + encodeURIComponent(dossier) + "/vocal", fichier, opts); },
    prendre: function (dossier) { return appel("POST", "taris/" + encodeURIComponent(dossier) + "/prise", {}).then(function (r) { rafraichir("taris"); return r; }); },
    liberer: function (dossier) { return appel("POST", "taris/" + encodeURIComponent(dossier) + "/prise", { liberer: true }).then(function (r) { rafraichir("taris"); return r; }); },
    repondre: function (dossier, data) { return appel("POST", "taris/" + encodeURIComponent(dossier) + "/verdict", data).then(function (r) { rafraichir("taris"); rafraichir("seances"); return r; }); },
    message: function (dossier, data) { return appel("POST", "taris/" + encodeURIComponent(dossier) + "/message", data).then(function (r) { rafraichir("taris"); return r; }); },
    /* Réaction (😂 ❤️ 🔥 🙏) sur un message de l'échange : { envoi, cible: "e" | "v" | id du message, emoji } ; le même emoji la retire. */
    reaction: function (dossier, data) { return appel("POST", "taris/" + encodeURIComponent(dossier) + "/reaction", data).then(function (r) { rafraichir("taris"); return r; }); },
    audio: function (fichier) { return "/api/taris/audio/" + encodeURIComponent(fichier); }
  });

  /* Notifications sur le téléphone (voir notifications.mjs et sw.js) */
  var notifs = Object.freeze({
    cle: function () { return appel("GET", "notifs/cle"); },
    abonner: function (abonnement) { return appel("POST", "notifs/abonnement", { abonnement: abonnement }); },
    desabonner: function (endpoint) { return appel("POST", "notifs/abonnement", { retirer: true, endpoint: endpoint }); },
    essai: function () { return appel("POST", "notifs/essai", {}); }
  });

  /* Audios des répétitions (voir serveur.mjs : audiosSeances, gardés 1 an sauf les épinglés) */
  var audiosSeances = Object.freeze({
    envoyer: function (seance, fichier, opts) {
      opts = opts || {};
      return envoiAudio("/api/audios-seances/" + encodeURIComponent(seance), fichier, opts,
        { khassida: opts.khassida || "", nom: opts.nom || "", ere: opts.ere || "", titre: opts.titre || "" }, "audiosSeances");
    },
    maj: function (id, data) { return appel("PATCH", "audios-seances/" + encodeURIComponent(id), data).then(function (r) { rafraichir("audiosSeances"); return r; }); },
    retirer: function (id) { return appel("DELETE", "audios-seances/" + encodeURIComponent(id)).then(function (r) { rafraichir("audiosSeances"); return r; }); },
    url: function (id, telecharger) { return "/api/audios-seances/fichier/" + encodeURIComponent(id) + (telecharger ? "?dl=1" : ""); },
    zip: function (seance) { return "/api/audios-seances/zip?" + (seance ? "seance=" + encodeURIComponent(seance) : "bientot=1"); },
    espace: function () { return appel("GET", "audios-seances/espace"); },
    commenter: function (seance, audio, texte) { return appel("POST", "audios-seances/commentaires", { seance: seance, audio: audio || "", texte: texte }).then(function (r) { rafraichir("commentairesAudios"); return r; }); },
    retirerCommentaire: function (id) { return appel("DELETE", "audios-seances/commentaires/" + encodeURIComponent(id)).then(function (r) { rafraichir("commentairesAudios"); return r; }); }
  });

  /* Lecture partagée (voir serveur.mjs : /api/lectures) */
  function lect(methode, ch, corps) { return appel(methode, ch, corps).then(function (r) { rafraichir("lectures"); return r; }); }
  var lectures = Object.freeze({
    creer: function (data) { return lect("POST", "lectures", data); },
    maj: function (id, data) { return lect("PATCH", "lectures/" + encodeURIComponent(id), data); },
    supprimer: function (id) { return lect("DELETE", "lectures/" + encodeURIComponent(id)); },
    ajouterKh: function (id, data) { return lect("POST", "lectures/" + encodeURIComponent(id) + "/khassidas", data); },
    retirerKh: function (id, kid) { return lect("DELETE", "lectures/" + encodeURIComponent(id) + "/khassidas/" + encodeURIComponent(kid)); },
    part: function (id, pid, action, membre) { return lect("POST", "lectures/" + encodeURIComponent(id) + "/parts/" + encodeURIComponent(pid), { action: action, membre: membre || "" }); }
  });

  var caps = { db: db, user: user, downloads: downloads, messages: messages, programme: programme, taris: taris, notifs: notifs, audiosSeances: audiosSeances, lectures: lectures };
  window.claude = Object.freeze({
    use: function (nom) {
      if (nom === "comptes") return admin().then(function (a) { return a ? comptes : null; });
      return Promise.resolve(caps[nom] || null);
    }
  });
})();
