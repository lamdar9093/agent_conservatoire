#!/usr/bin/env bash
# À lancer sur le VPS, une seule fois : la base principale devient le PostgreSQL du VPS, et Neon garde une copie de secours.
#   bash basculer-base.sh          bascule
#   bash basculer-base.sh retour   revient à Neon comme base principale (après une dernière copie)
# L'appli reprend elle-même toutes les données de Neon à son démarrage ; si Neon est bloqué par son quota, la page de pause
# reste affichée et la reprise se fait seule dès qu'il répond. Rien n'est effacé chez Neon.
set -euo pipefail
cd "$(dirname "$0")"
umask 077
[ -f .env ] || { echo "Fichier .env introuvable."; exit 1; }
valeur() { grep -E "^$1=" .env | tail -1 | cut -d= -f2- || true; }

if [ "${1:-}" = "retour" ]; then
  [ -f .env.avant-bascule ] && [ -n "$(valeur COPIE_URL)" ] || { echo "Pas de bascule à annuler."; exit 1; }
  echo "Dernière copie vers Neon (la plateforme est arrêtée pour que rien ne se perde)…"
  docker compose stop app
  if ! docker compose run --rm --no-deps -T app node plateforme/local/copie.mjs; then
    docker compose start app; echo "Copie impossible : on reste sur la base du VPS, rien n'a changé."; exit 1
  fi
  docker compose stop base
  mv .env .env.vps; cp .env.avant-bascule .env
  docker compose up -d
  echo "Retour à Neon fait. Les données du VPS restent dans le volume conservatoire-base."
  echo "Avant une nouvelle bascule, supprimez ce volume devenu ancien : docker compose --profile vps rm -sf base && docker volume rm conservatoire-base"
  exit 0
fi

[ -z "$(valeur COPIE_URL)" ] || { echo "La bascule est déjà faite."; exit 1; }
if docker volume inspect conservatoire-base >/dev/null 2>&1; then
  echo "Un ancien volume conservatoire-base existe déjà : ses données pourraient être périmées. Rien n'a été changé."; exit 1
fi
neon="$(grep -E '^DATABASE_URL=' .env | tail -1 | cut -d= -f2-)"
case "$neon" in *neon.tech*) ;; *) echo "DATABASE_URL n'est pas une adresse Neon : rien n'a été changé."; exit 1;; esac
docker compose --profile vps pull base

cp .env .env.avant-bascule
mdp="$(openssl rand -hex 24)"
{ grep -vE '^(DATABASE_URL|COPIE_URL|BASE_MDP|COMPOSE_PROFILES)=' .env.avant-bascule || true
  echo; echo "DATABASE_URL=postgresql://conservatoire:$mdp@conservatoire-base:5432/conservatoire"
  echo "BASE_MDP=$mdp"; echo "COPIE_URL=$neon"; echo "COMPOSE_PROFILES=vps"; } > .env
docker compose up -d

echo "Reprise des données de Neon…"
for _ in $(seq 1 40); do
  if docker compose exec -T app wget -q -O - http://127.0.0.1:8080/api/sante 2>/dev/null | grep -q '"pause":false'; then
    docker compose logs app | grep "Base principale remplie" || true
    echo "Bascule terminée : la plateforme utilise maintenant la base du VPS."; exit 0
  fi
  sleep 3
done
echo "La plateforme est encore en pause. Si Neon est bloqué par son quota, il n'y a rien à faire : elle reprendra les données et"
echo "s'ouvrira seule dès qu'il répondra. Derniers messages :"
docker compose logs --tail=5 app
