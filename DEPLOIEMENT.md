# Déploiement : https://conservatoire.mthbichri.ca

Même principe que gobering :
- Docker derrière Traefik (réseau `traefik-net`, certificat Let's Encrypt) ;
- un seul environnement, la production ;
- chaque `push` sur `main` déploie automatiquement par GitHub Actions.

| Fichier | Rôle |
|---|---|
| `Dockerfile` | Image Node 22 (alpine) : `plateforme/` et la dépendance `pg`, avec un utilisateur sans privilèges et un contrôle de santé sur `/api/sante`. |
| `docker-compose.yml` | Service `app` (conteneur `conservatoire-app`), avec les étiquettes Traefik pour `conservatoire.mthbichri.ca`. |
| `.github/workflows/deploy.yml` | En SSH sur le VPS : `git pull`, construction, redémarrage, puis vérification que la nouvelle version répond. |
| `env.example` | Modèle du `.env` du VPS. |

Les données sont dans Neon : le conteneur ne garde rien. Il refuse de démarrer sans `DATABASE_URL`.

**Exception : les audios des Taris** enregistrés par les membres (fichiers trop lourds pour la base). Ils sont sur le disque du VPS, dans le volume Docker `conservatoire-audios` (monté sur `/app/audios`), créé tout seul au premier déploiement et gardé à chaque mise à jour. ffmpeg, inclus dans l'image, convertit chaque envoi en m4a (lisible sur tous les téléphones). **Les audios des répétitions** (ajoutés dans chaque séance) sont dans le même volume, sous-dossier `seances/` : compressés en mono 48 kb/s (environ 22 Mo par heure d'audio), effacés automatiquement un an après la répétition sauf ceux épinglés. La place libre du disque se voit dans Réglages › Sauvegarde (alerte à 80 %). Ne lancez jamais `docker compose down -v` : l'option `-v` effacerait ce volume.

## Si la base ne répond plus (quota Neon atteint, panne)

- Les membres voient une page de pause (`plateforme/pause.html`) avec le logo du dahira, au lieu d'un « 404 page not found ».
- Le serveur réessaie la base chaque minute (`plateforme/local/pause.mjs`). Dès qu'elle répond, la plateforme revient seule, même sur les pages de pause restées ouvertes. Il n'y a rien à relancer.
- Pour savoir où on en est : https://conservatoire.mthbichri.ca/api/sante répond `"pause":true` ou `"pause":false`. La cause est dans `docker compose logs --tail=50 app`.
- Quota gratuit de Neon : 100 CU-h par mois. La base se met en veille quand personne ne l'utilise ; ne jamais ajouter de tâche qui la lit toutes les quelques minutes, elle ne dormirait plus.
- Un « 404 page not found » veut dire que le conteneur lui-même est arrêté (ou en train de démarrer, quelques secondes à chaque mise en ligne).

## Base sur le VPS, copie de secours chez Neon

Avant la bascule, la base principale est Neon. Après, c'est le PostgreSQL du VPS (conteneur `conservatoire-base`, volume `conservatoire-base`, jamais ouvert sur Internet), et Neon garde une copie.

**Basculer (une seule fois, sur le VPS) :**
```bash
cd /var/www/agent_conservatoire && git pull && bash basculer-base.sh
```
Le script change `.env` (l'ancien est gardé dans `.env.avant-bascule`), démarre la base, puis l'appli reprend elle-même toutes les données de Neon et vérifie qu'elles sont identiques. Les membres voient la page de pause pendant ce temps. Si Neon est encore bloqué par son quota, la reprise se fait seule dès qu'il répond.

**Ensuite :**
- Copie vers Neon après un changement, une fois par heure au plus (`plateforme/local/copie.mjs`). État dans Réglages › Sauvegarde ; l'admin est prévenu si aucune copie n'a réussi depuis plus d'un jour.
- Neon bloqué : la plateforme continue, la copie attend.
- Disque du VPS perdu : réinstallez avec le même `.env` ; la base vide est remplie depuis Neon au démarrage (au pire, la dernière heure de changements manque). Gardez donc une copie de ce `.env` ailleurs que sur le VPS. Les audios ne sont pas dans Neon : voir « Copie de sauvegarde des audios » plus bas.
- Une suppression faite par erreur est copiée aussi : la « Sauvegarde complète » de Réglages reste utile.
- Copie immédiate : `docker compose exec app node plateforme/local/copie.mjs`
- Revenir à Neon : `bash basculer-base.sh retour`
- Ne lancez jamais `docker compose down -v` : l'option `-v` effacerait la base et les audios.

## Première mise en place (une seule fois)

### 1. DNS
Chez le fournisseur du domaine `mthbichri.ca`, créez un enregistrement **A** : `conservatoire` vers l'adresse IP du VPS (la même que gobering). Traefik obtient le certificat HTTPS tout seul une fois le DNS propagé.

### 2. Le code sur le VPS
```bash
sudo mkdir -p /var/www/agent_conservatoire && sudo chown $USER /var/www/agent_conservatoire
git clone https://github.com/lamdar9093/agent_conservatoire.git /var/www/agent_conservatoire
cd /var/www/agent_conservatoire
```
Si le dépôt est privé, il faut que le VPS puisse le lire. Ajoutez une *deploy key* : générez une clé avec `ssh-keygen -t ed25519` sur le VPS, collez la clé publique dans GitHub → Settings → Deploy keys, puis clonez avec `git@github.com:lamdar9093/agent_conservatoire.git`.

### 3. Le fichier `.env`
```bash
cp env.example .env
nano .env          # DATABASE_URL (Neon) et PUBLIC_URL=https://conservatoire.mthbichri.ca
chmod 600 .env
```

### 4. Premier lancement
```bash
docker compose up -d --build
docker compose ps              # l'état doit passer à « healthy »
docker compose logs -f app     # Ctrl + C pour quitter
```
Ouvrez ensuite https://conservatoire.mthbichri.ca.

### 5. Secrets GitHub (déploiement automatique)
Dans le dépôt, allez dans Settings → Secrets and variables → Actions, et ajoutez les mêmes valeurs que pour gobering :

| Secret | Valeur |
|---|---|
| `VPS_HOST_PROD` | Adresse IP du VPS |
| `VPS_USER` | Utilisateur SSH |
| `SSH_PRIVATE_KEY_PROD` | Clé SSH privée |
| `SSH_PORT_PROD` | Port SSH |

À partir de là, chaque `git push` sur `main` met la plateforme à jour. Le suivi se fait dans l'onglet **Actions** du dépôt. L'ancienne version reste en ligne pendant la construction de la nouvelle.

## Au quotidien

- **Créer ou recréer un accès administrateur :**
  `docker compose exec app node plateforme/local/admin.mjs "Prénom Nom"`
- **Voir les journaux :** `docker compose logs --tail=100 app`
- **Place prise par les audios des Taris :** `docker system df -v | grep conservatoire-audios`
- **Copie de sauvegarde des audios :** `docker run --rm -v conservatoire-audios:/a -v "$PWD":/b alpine tar czf /b/audios-taris.tgz -C /a .`
- **Redémarrer :** `docker compose restart app`
- **Changer le mot de passe Neon :** Neon → Roles → Reset password, puis mettez à jour `.env` sur le VPS (`COPIE_URL` après la bascule, `DATABASE_URL` avant) et sur le Mac. Lancez ensuite `docker compose up -d` sur le VPS.
