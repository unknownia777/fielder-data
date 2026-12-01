# fielder-data — le bot de données de Fielder

Toutes les heures, GitHub lance `scripts/update.mjs`. Le script :

1. récupère sur l'API TheFootData les matchs seniors masculins du **Grand Est**, d'hier jusqu'à J+14 : N1 et N2 (matchs joués dans le Grand Est), R1 à R3 de la Ligue du Grand Est et D1 à D8 de ses 10 districts (Alsace, Mosellan, Meurthe-et-Moselle, Pays-Haut, Meuse, Vosges, Ardennes, Aube, Marne, Haute-Marne) ;
2. y ajoute les stades (positions GPS), les classements et la forme des équipes ;
3. publie un fichier par département sur la branche `data` : `data/index.json` et `data/d/67.json`, `data/d/68.json`…

L'app télécharge seulement les fichiers des départements proches de l'utilisateur. Elle n'appelle jamais l'API.

## Mise en place (10 minutes, gratuit)

1. **Clé API TheFootData** : crée un compte sur thefootdata.com, puis va dans **Mon compte → API → Générer une clé**. Copie-la tout de suite, elle ne s'affiche qu'une fois.
   Un passage normal ne demande qu'environ 60 à 150 requêtes, mais sans clé la limite de 100 requêtes par heure est partagée avec tous les utilisateurs de GitHub Actions. La clé t'assure tes propres 1 000 requêtes par heure.
2. **Dépôt GitHub** : crée un dépôt nommé exactement `fielder-data`, en **public**. L'app lit les fichiers sans identifiant, donc un dépôt privé ne marcherait pas.
3. **Envoie les fichiers** : clique sur **Add file → Upload files** et glisse le contenu du dossier, y compris le dossier `.github`.
   L'explorateur Windows masque parfois les dossiers qui commencent par un point. Si le glisser-déposer ne prend pas `.github`, crée le fichier à la main : **Add file → Create new file**, nom `.github/workflows/update.yml`, puis colle son contenu.
4. **Ajoute la clé comme secret** : va dans **Settings → Secrets and variables → Actions → New repository secret**.
   - Nom : `TFD_KEY`
   - Valeur : ta clé
5. **Autorise le bot à publier** : va dans **Settings → Actions → General → Workflow permissions** et coche **Read and write permissions**, puis clique sur **Save**.
6. **Premier lancement** : va dans l'onglet **Actions**, ouvre **Mise à jour des matchs** et clique sur **Run workflow**. Compte 3 à 10 minutes.
   À la fin, le journal affiche par exemple : `Publié : 1 200 matchs dans 10 départements`.
7. **Dans l'app**, ouvre `api.js` et remplace `TON_PSEUDO` par ton nom d'utilisateur GitHub dans `DATA_URL`.

## Bon à savoir

- **Le premier passage est le plus lourd** : il charge les compétitions, les clubs et les stades du Grand Est. S'il atteint la limite, il s'arrête proprement et reprend au passage suivant.
- **Pour passer plus tard à toute la France**, il suffira de changer la liste des ligues dans `scripts/update.mjs`.
- **Les scores officiels sont mis à jour toutes les heures.** Pendant les matchs, le direct vient des supporters dans l'app.
- **Le journal de chaque passage** se trouve dans l'onglet Actions : nombre de requêtes, quota restant, matchs publiés.
- **Usage commercial** : avant de publier l'app, demande l'accord de TheFootData (contact@thefootdata.com).
