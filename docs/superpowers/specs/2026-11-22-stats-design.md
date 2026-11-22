# Page Statistiques — design (court)

## Pourquoi
Voir ce qui casse (une source muette des jours, comme Obrigoz), ce que Nuvio reçoit vraiment
(vitesse, qualité, langue), et quelles sources valent le coup. Validé par l'utilisateur le 2026-11-22.

## Approches
- **Fichier JSONL + agrégation à la demande (retenue)** : un événement par scan/requête dans
  `data/stats.jsonl`, agrégé par l'API de la WebUI (mémo 60 s). Zéro dépendance, survit aux redémarrages.
- Prometheus + Grafana : écarté, deux services de plus pour un usage perso.
- Compteurs en mémoire : écarté, perdus au redémarrage, pas d'historique 30 j.

## Ce qui est enregistré
- `req` (chaque appel `/stream`) : durée, nb de flux rendus, cache touché ou non, titre.
- `scan` (chaque résolution réelle, une fois les sondes finies) : par source (durée, liens bruts,
  erreur/timeout), par extraction (hébergeur, ok/raison, durée), par flux final (source, hébergeur,
  hauteur, débit, mesuré/estimé, langue, injoignable).
- `px` (toutes les 10 min, si trafic) : octets et requêtes du proxy de flux, par source.
- Rétention 30 jours, purge au démarrage puis chaque jour.

## Page (onglet « Stats »)
1. Santé : alertes (source muette, hébergeur < 50 %, disjoncteurs) + chiffres 24 h (req, p50/p95, % OK, cache).
2. Tableau des sources triable : réussite, p50/p95, timeouts, bruts→lisibles, résolution et débit moyens,
   % VF, exclusivité, dernier succès, tendance 7 j.
3. Hébergeurs : taux d'extraction, raisons d'échec, durée, débit moyen.
4. Qualité : répartition des définitions, histogramme des débits, langues, « 1080p+ sous 1,5 Mb/s » par source.
5. Usage : requêtes par heure/jour, titres les plus demandés, trafic du proxy par source.
Fenêtre sélectionnable 24 h / 7 j / 30 j. Graphiques en SVG maison.

## Non-objectifs
Pas de stats de visionnage réel (l'addon ne le sait pas), pas de Prometheus, pas de dépendance.

## Laissé au builder
Seuils exacts des alertes, mise en page fine, noms des champs du JSONL.
