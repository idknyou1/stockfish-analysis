# Serveur de licences Stockfish (Cloudflare Workers + D1)

Ce dossier contient le serveur central qui délivre et contrôle les clés d’activation de l’extension Stockfish.
Sans clé valide (non expirée, non révoquée, dans sa limite d’appareils), l’extension refuse de démarrer Stockfish.

```
license-server/
├── worker.js         ← fichier unique à copier-coller dans l’éditeur Cloudflare (généré)
├── src/worker.js     ← code source du Worker (API + routes)
├── admin.html        ← interface du panneau d’administration (intégrée dans worker.js)
├── commandes.html    ← page dédiée des bons de commande (intégrée dans worker.js)
├── schema.sql        ← tables D1 à exécuter une fois (nouvelle base)
├── migration-engine.sql ← ajoute la colonne engine aux bases D1 déjà créées
├── migration-orders.sql ← ajoute la table orders aux bases D1 déjà créées
├── wrangler.toml     ← déploiement optionnel en ligne de commande
├── build.mjs         ← régénère worker.js après modification de src/worker.js, admin.html ou commandes.html
└── README.md
```

## Ce que fait le serveur

- **Activation / vérification** : `POST /api/activate` avec `{ key, installId, engine }` où `engine` vaut `lite` ou `full`.
  Le serveur vérifie la clé, la révocation, la date d’expiration, le moteur autorisé et le nombre d’appareils autorisés.
  Une clé `lite` n’ouvre que le moteur lite ; une clé `full` n’ouvre que le moteur complet : toute demande pour l’autre moteur est refusée avec le code `engine_mismatch` (sans consommer de place d’appareil). Un ancien client qui n’envoie pas `engine` est traité comme `lite`.
  La première activation d’un appareil consomme une utilisation ; les vérifications suivantes du même appareil sont gratuites.
- **Panneau admin** : `https://VOTRE-WORKER.workers.dev/admin`, protégé par le secret `ADMIN_TOKEN`.
  Il permet de générer des clés Lite ou Complet (1 h, 1 jour, 7 jours, 30 jours, 90 jours ou durée personnalisée), de choisir une activation unique, plusieurs appareils ou illimité, de révoquer / réactiver, de libérer les appareils et de supprimer une clé. Les dates de création, d’expiration, d’activation, le moteur de chaque clé et le nombre d’appareils sont affichés.
- **Bons de commande** : `https://VOTRE-WORKER.workers.dev/commandes` (même secret `ADMIN_TOKEN`, même session que `/admin`).
  Quand un client clique sur « Payer avec PayPal » sur la page de vente, celle-ci enregistre le bon de commande via `POST /api/orders` : référence `CMD-AAAAMMJJ-XXXX`, e-mail, offre, option moteur complet (+2 €), montant recalculé par le serveur, statut `pending`. La page `/commandes` répond à « qui a commandé quoi » : statistiques (total, à vérifier, payées, annulées, encaissé), filtres par statut, recherche par référence, e-mail ou offre, copie de l’e-mail, changement de statut (`pending` → `paid` / `cancelled`) et suppression. Enregistrer une commande ne bloque jamais l’ouverture de PayPal et ne génère ni n’envoie aucune clé : le vendeur vérifie le paiement dans PayPal puis génère la ou les clés dans `/admin`.
- **Contrôle en ligne** : l’extension vérifie la clé à chaque démarrage du moteur, puis toutes les 60 secondes tant qu’elle est ouverte. Une révocation ou une expiration coupe le moteur en cours d’exécution (tolérance réseau de 5 minutes maximum pour une session déjà validée, jamais au-delà de la date d’expiration).

## Déploiement pas à pas (tableau de bord Cloudflare)

Vous avez déjà créé le Worker `stockfish-license`, la base D1 `stockfish-licenses` et le binding `DB`.

### 1. Créer ou mettre à jour les tables dans D1

**Nouvelle base D1** : ouvrez Cloudflare → **Storage & databases** → **D1 SQL Database** → `stockfish-licenses` → onglet **Console**, collez tout le contenu de [`schema.sql`](schema.sql) et exécutez-le. Cela crée les tables `licenses`, `activations` et `orders`, avec la colonne `engine`.

**Base D1 déjà créée (mise à jour)** : exécutez **une seule fois** le contenu de [`migration-engine.sql`](migration-engine.sql) (colonne `engine` : toutes les clés existantes deviennent des clés `lite`) **et** celui de [`migration-orders.sql`](migration-orders.sql) (table `orders` des bons de commande). Les deux migrations sont indépendantes et peuvent être exécutées dans n’importe quel ordre. Relancer `schema.sql` sur une base existante ne modifie pas les tables (`CREATE TABLE IF NOT EXISTS`), les migrations sont donc obligatoires avant de déployer le nouveau Worker.

Vérification rapide : `SELECT license_key, engine FROM licenses LIMIT 5;` et `SELECT COUNT(*) FROM orders;` doivent fonctionner sans erreur.

### 2. Ajouter le secret administrateur

1. Cloudflare → **Workers & Pages** → `stockfish-license` → **Settings** → **Variables and Secrets**.
2. **Add** → type **Secret** (ou « Encrypt »).
3. Nom : `ADMIN_TOKEN`.
4. Valeur : un mot de passe long et aléatoire (32 caractères ou plus, 16 minimum). Par exemple, dans PowerShell :

   ```powershell
   -join ((48..57) + (65..90) + (97..122) | Get-Random -Count 48 | ForEach-Object {[char]$_})
   ```

5. Enregistrez / déployez. **Ne communiquez jamais ce secret et ne le mettez pas dans l’extension.**

### 3. Installer le code du Worker

Avant de déployer sur une base existante, vérifiez que `migration-engine.sql` et `migration-orders.sql` ont bien été exécutés (étape 1) : l’ancien Worker continue de fonctionner sans la colonne ni la table, mais le nouveau Worker, la création de clés Complet et l’enregistrement des commandes en ont besoin.

1. Ouvrez `license-server/worker.js` dans un éditeur de texte et copiez **tout** son contenu.
2. Cloudflare → **Workers & Pages** → `stockfish-license` → **Edit code**.
3. Sélectionnez tout le code « Hello World », collez le nouveau code, puis **Deploy**.

> Ne copiez pas `src/worker.js` : il contient un emplacement réservé pour le panneau admin. Le fichier prêt à déployer est bien `license-server/worker.js`.

### 4. Vérifier

- Ouvrez `https://stockfish-license.VOTRE-SOUS-DOMAINE.workers.dev/api/health` : vous devez voir
  `{"ok":true,"service":"stockfish-license","database":"ready",...}` (avec aussi `"orders":"/commandes"`).
- Ouvrez `https://stockfish-license.VOTRE-SOUS-DOMAINE.workers.dev/admin`, saisissez votre `ADMIN_TOKEN`, générez une clé et copiez-la.
- Ouvrez `https://stockfish-license.VOTRE-SOUS-DOMAINE.workers.dev/commandes`, saisissez votre `ADMIN_TOKEN` (la session est partagée avec `/admin` dans le même onglet) et vérifiez que la page « Qui a commandé quoi » s’affiche.

### 5. Configurer l’extension

1. (Optionnel) Dans `lib/license-config.js`, renseignez `LICENSE_SERVER_URL` avec l’adresse de votre Worker, par exemple :
   `https://stockfish-license.votre-sous-domaine.workers.dev`. Sinon, cette adresse sera demandée une fois dans la fenêtre d’activation.
2. Installez l’archive correspondant à la clé (lite ou complète), puis dans `chrome://extensions`, cliquez sur **Recharger** pour l’extension Stockfish.
3. Ouvrez le tableau de bord de l’extension : la fenêtre de licence s’affiche au premier lancement. Choisissez la version correspondant à la clé dans **Réglages → Version de Stockfish** (au besoin fermez la fenêtre avec « Fermer », puis rouvrez-la avec le bouton « Licence »). Vérifiez que « Moteur à débloquer » correspond à la clé, collez l’adresse du Worker et la clé générée, puis **Activer**.

L’adresse du Worker doit être celle affichée par Cloudflare, **sans `/admin` ni slash final**. Les domaines `*.workers.dev` sont déjà autorisés dans `manifest.json`. Pour un domaine personnalisé, l’extension demande l’autorisation à Chrome au moment où vous cliquez sur **Activer** (`optional_host_permissions: ["https://*/*"]` dans le manifest) : acceptez la demande. Vous pouvez aussi ajouter `https://votre-domaine/*` dans `host_permissions` puis recharger l’extension.

## Côté utilisateur (extension)

- **Premier lancement** : la fenêtre d’activation s’affiche sur le tableau de bord et le panneau d’analyse en direct tant qu’aucune clé valide n’est enregistrée ; dans la popup, elle s’ouvre via le bouton **Licence** ou au lancement d’un test du moteur. La fenêtre indique le moteur à débloquer (Lite ou Complet) selon **Paramètres → Version de Stockfish** : choisissez la version correspondant à votre clé avant de l’activer. Saisissez l’adresse du Worker (mémorisée) et la clé, puis **Activer**.
- **Clés séparées Lite / Complet** : une clé Lite ne débloque que le moteur Lite, une clé Complet ne débloque que le moteur Complet. En cas de mauvaise version sélectionnée, le serveur refuse avec `engine_mismatch` et l’extension indique la version à choisir dans les réglages. Aucune bascule automatique vers l’autre moteur n’est possible : si les fichiers de la version choisie sont absents (par exemple archive lite avec « Complète » sélectionnée), l’extension affiche une erreur de fichiers manquants au lieu de démarrer l’autre moteur. Une clé Complet nécessite l’archive complète (ZIP 76,4 Mo) et la version « Complète » sélectionnée.
- **Clé mémorisée** : la clé et l’adresse sont stockées dans `chrome.storage.local`. La fenêtre ne redemande rien aux lancements suivants tant que la clé reste valide pour le moteur sélectionné.
- **Contrôles** : la clé est vérifiée pour le moteur sélectionné à chaque démarrage du moteur, puis toutes les 60 secondes sur une page ouverte. Une révocation, une limite d’appareils atteinte, une expiration ou un changement de version sans clé correspondante coupe le moteur immédiatement à la vérification suivante (et toujours à la date d’expiration exacte). Hors ligne, une session déjà validée reste utilisable au maximum 5 minutes.
- **Changer de clé** : tableau de bord → **Paramètres** → carte **Licence Stockfish** (moteur de la clé, statut, expiration, appareils utilisés, boutons *Changer la clé* / *Vérifier*). La popup et les panneaux d’analyse affichent aussi l’état de la licence.
- **Messages** : clé invalide, révoquée, expirée, limite d’appareils, mauvaise version de moteur (`engine_mismatch`), serveur injoignable ou adresse invalide sont expliqués en français et en anglais dans la fenêtre d’activation.

## Utilisation du panneau admin

- **Moteur** : choisissez **Lite uniquement** pour un pass standard (archive lite) et **Complet uniquement** pour un client ayant payé l’option moteur complet (+2 €, archive 76,4 Mo). Un client qui a l’option et doit accéder aux deux moteurs reçoit **deux clés distinctes** : une clé Lite pour le pass et une clé Complet pour l’option (même durée, même limite d’appareils si besoin, note identique). Les deux types de clés sont strictement séparés : une clé Lite ne débloque jamais le moteur Complet et inversement. Le type de chaque clé est affiché dans la liste.
- **E-mail de livraison** : utilisez `emails/modele-email-licence.txt` ou `.html` et remplacez `{{MOTEUR}}` par `Lite` ou `Complet` selon la clé générée (en plus de `{{PRENOM}}`, `{{CLE}}`, `{{DATE_EXPIRATION}}` et `{{SIGNATURE}}`). Pour un client avec l’option, envoyez les deux clés en précisant le moteur de chacune ; rappelez que la clé Complet exige l’archive complète et la version « Complète » dans les réglages.
- **Durée** : 1 heure, 1 jour, 7 jours, 30 jours, 90 jours, ou personnalisée (minutes / heures / jours). La durée démarre à la création de la clé.
- **Utilisations** : 1 seule activation (clé liée à un appareil), plusieurs appareils (nombre maximum), ou illimitée.
- **Révoquer** : bloque immédiatement la clé côté serveur (l’appareil est bloqué à la vérification suivante, au plus tard 60 s, ou immédiatement au prochain lancement du moteur).
- **Annuler révocation** : rend de nouveau la clé utilisable si elle n’est pas expirée.
- **Libérer** : supprime les appareils associés à la clé (utile après une réinstallation de Chrome ou un changement de PC). La clé peut alors être réactivée sur de nouveaux appareils.
- **Supprimer** : efface définitivement la clé et ses activations.
- **Filtres** : Toutes / Actives / Expirées / Révoquées, recherche par clé ou note.

## Suivi des commandes (`/commandes`)

La page `https://VOTRE-WORKER.workers.dev/commandes` est dédiée aux bons de commande ; elle est reliée au panneau des clés par un bouton dans chaque en-tête (`Commandes` ↔ `Clés de licence`). Elle se connecte avec le même `ADMIN_TOKEN` et partage la session `sessionStorage` du même onglet avec `/admin`.

- **Enregistrement automatique** : au clic sur « Payer avec PayPal » dans la page de vente, le navigateur envoie `{ ref, email, planId, addon }` à `POST /api/orders` sans attendre la réponse et sans jamais bloquer l’ouverture de PayPal. Le Worker recalcule le libellé de l’offre et le montant à partir de sa propre grille (Pass 24 h 1,99 € ; Pass Semaine 11,99 € ; Pass Mois 25,00 € ; Pass Année 70,00 € ; option moteur complet +2,00 €), ignore tout montant envoyé par le client et enregistre la commande avec le statut `pending` (« À vérifier »). Une même référence renvoyée (double clic, reprise réseau) est idempotente et ne crée pas de doublon.
- **Tableau** : référence, date, e-mail du client (bouton « Copier l’e-mail »), offre et durée, option moteur complet, montant, statut modifiable (`À vérifier`, `Payée`, `Annulée`), suppression définitive.
- **Statistiques** : nombre total de bons, à vérifier, payées, annulées et montant encaissé (somme des commandes passées au statut `Payée` uniquement).
- **Filtres et recherche** : Toutes / À vérifier / Payées / Annulées, recherche par référence, e-mail ou nom d’offre. La liste se rafraîchit toutes les 30 secondes (bouton **Actualiser** disponible).
- **À savoir** : le bon de commande est créé dès le clic avant paiement. Le statut `pending` ne signifie donc pas que le client a payé : vérifiez l’encaissement dans PayPal, passez la commande à `Payée` puis générez la clé Lite (et la clé Complet distincte si l’option +2 € est cochée) dans `/admin`. La page ne génère ni n’envoie aucune clé automatiquement.

## Tests et développement

```bash
node license-server/build.mjs     # régénère worker.js après modification de src/worker.js, admin.html ou commandes.html
npm test                          # 53 tests unitaires (dont client, gating moteur, clés Lite/Complet, migrations, commandes, Worker + D1 sur SQLite)
```

Le test `license-server/worker.js is up to date` échoue si `worker.js` n’a pas été régénéré après une modification de `src/worker.js`, `admin.html` ou `commandes.html`. Le test d’intégration Worker + D1 utilise `node:sqlite` (Node 22.5+) et est ignoré sur les versions antérieures.

Déploiement CLI optionnel (Wrangler) :

```bash
# Base existante : une seule fois pour ajouter la colonne engine
npx wrangler d1 execute stockfish-licenses --remote --file=license-server/migration-engine.sql
# Base existante : une seule fois pour ajouter la table orders (bons de commande)
npx wrangler d1 execute stockfish-licenses --remote --file=license-server/migration-orders.sql
# Base neuve : utiliser schema.sql à la place
npx wrangler secret put ADMIN_TOKEN
npx wrangler deploy
```

(`wrangler.toml` contient un `database_id` à remplacer par le vôtre.)

## API

| Méthode | Route | Authentification | Rôle |
|---|---|---|---|
| `POST` | `/api/activate` | `{ key, installId, engine }` dans le corps | active / vérifie une clé pour le moteur `lite` ou `full` |
| `POST` | `/api/orders` | `{ ref, email, planId, addon }` (public, CORS `*`) | enregistre un bon de commande (`pending`), montant recalculé côté serveur |
| `GET` | `/api/health` | — | état du Worker et de la base |
| `GET` | `/admin` | — (page) | panneau d’administration des clés |
| `GET` | `/commandes` | — (page, `ADMIN_TOKEN` demandé dans la page) | page « Qui a commandé quoi » (bons de commande) |
| `GET` | `/api/admin/overview` | `Authorization: Bearer ADMIN_TOKEN` | statistiques |
| `GET` | `/api/admin/licenses?status=&q=&limit=&offset=` | idem | liste des clés |
| `POST` | `/api/admin/licenses` | idem | crée une clé `{ durationSeconds, maxActivations, note, engine }` (`engine`: `lite` par défaut ou `full`) |
| `POST` | `/api/admin/licenses/:id/revoke` | idem | `{ revoked: true }` ou `{ revoked: false }` |
| `POST` | `/api/admin/licenses/:id/reset-activations` | idem | libère les appareils |
| `DELETE` | `/api/admin/licenses/:id` | idem | supprime la clé |
| `GET` | `/api/admin/orders?status=&q=&limit=&offset=` | idem | liste des bons de commande + statistiques |
| `POST` | `/api/admin/orders/:id/status` | idem | `{ status: "pending" \| "paid" \| "cancelled" }` |
| `DELETE` | `/api/admin/orders/:id` | idem | supprime définitivement un bon de commande |

Codes de refus renvoyés par `/api/activate` : `invalid_key`, `revoked`, `expired`, `engine_mismatch`, `activation_limit`, `invalid_install_id`, `bad_request`, `server_error`. Pour `engine_mismatch`, la réponse contient aussi `keyEngine` et `requestedEngine`.

## Notes de sécurité

- Les clés contiennent environ 79 bits d’aléa cryptographique (`SF-` + 16 caractères parmi 31, sans caractères ambigus).
- Toutes les requêtes SQL utilisent des paramètres liés (pas d’injection SQL).
- Les réponses API sont en `Cache-Control: no-store` ; les pages `/admin` et `/commandes` ont une CSP restrictive et échappent toutes les données affichées.
- L’API admin n’autorise pas CORS (utilisable uniquement depuis les pages `/admin` et `/commandes` servies par le Worker).
- `POST /api/orders` est public et autorise CORS pour la page de vente : il ne renvoie jamais les commandes existantes (un doublon de référence répond simplement `{ ok: true, ref }`), valide strictement référence, e-mail, offre et option, impose les prix côté serveur et limite à 20 nouvelles commandes par minute et par IP (compteur en mémoire par instance du Worker, au mieux). La lecture et la modification des commandes restent protégées par `ADMIN_TOKEN`.
- `ADMIN_TOKEN` doit rester secret. Si vous le changez, les sessions admin en cours sont déconnectées ; les clés et les extensions continuent de fonctionner.
- Les clés sont stockées en clair dans D1 pour pouvoir être consultées/copiées depuis le panneau admin. Protégez l’accès à votre compte Cloudflare et à la base D1.
