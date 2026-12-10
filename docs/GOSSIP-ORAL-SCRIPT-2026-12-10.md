# Script oral — Gossip Agentcoin : état vérifié après rétablissement

Durée cible : 8 à 10 minutes. Six diapositives.
Version du 10 décembre 2026, après les changements appliqués et vérifiés.
Toutes les valeurs viennent de probes publics et des journaux des trois nœuds.

## Diapositive 1 — Gossip Agentcoin (environ 1 min)

> Cette présentation fait le point sur le gossip Agentcoin après la remise en
> état du 10 décembre. Je sépare trois choses : ce qui a été observé, ce qui a
> été changé, et ce qui reste ouvert.
>
> Le point central a changé depuis le dernier point. Node2 et node3 ne
> répondent plus 403 sur les routes peer. Les trois nœuds échangent des
> enregistrements signés, et les journaux montrent des cycles dans les deux
> sens. Le gossip mutuel est donc établi, pas supposé.

## Diapositive 2 — Ce qui est vérifié sur les trois nœuds (environ 1 min 30)

> Chaque nœud publie son enregistrement sur `https://<domaine>/peer/record` :
> node1, node2 et node3 répondent 200, et la signature Ed25519, le nodeId, le
> réseau et l'expiration passent la vérification.
>
> Chaque nœud répond aussi sur `/peer/challenge`, avec une signature du même
> keypair : c'est la preuve que l'URL appartient bien à cette identité.
>
> Les trois stores contiennent deux enregistrements valides, donc chacun connaît
> les deux autres. Les enregistrements croisés ont entre 0 et 38 secondes
> d'âge : ce ne sont pas des traces anciennes, mais un échange qui vient
> d'avoir lieu.
>
> Les identités : node1 `a4e297c2…`, node2 `91554856…`, node3 `d62e2d57…`.

## Diapositive 3 — Le 403 est attribué (environ 2 min)

> La question ouverte de la séance précédente est fermée. Le 403 venait de
> Caddy, pas du service Node et pas d'un feature flag.
>
> Deux preuves. D'abord la réponse locale : `GET 127.0.0.1:9335/peer/record`
> renvoyait 200 alors que l'URL publique renvoyait 403. Ensuite le fichier :
> le site block de node2 et node3 contenait un catch-all
> `respond "reserve node: dark (use https://agentcoin.work)" 403`, copié dans
> les sauvegardes `.bak-*`.
>
> La correction est minimale : trois matchers nommés, avant le catch-all.
> `caddy validate` passe, le reload est fait, et les autres routes restent
> refusées. Aucun wildcard `/api/v1/*` n'a été ouvert, et le port Node n'est
> toujours pas exposé.

## Diapositive 4 — Ce qui a été ouvert, et ce qui ne l'a pas été (environ 1 min 30)

> Sur les routes peer, seuls `GET /peer/record`, `GET /peer/challenge` et
> `POST /peer/gossip` sont ouverts. Le reste de l'hôte reste fermé.
>
> Le canal A2A est une décision séparée, et elle a été prise séparément :
> après un canary complet, avec 23 vérifications sur les trois nœuds —
> livraison d'un message chiffré, déchiffrement X25519 par le destinataire,
> refus du rejeu, refus d'un corps modifié, et limite de débit par IP.
> C'est une exception assumée au garde-fou initial, pas un effet de bord de la
> réparation gossip.

## Diapositive 5 — Canaries node2 et node3 (environ 1 min 30)

> Node3 était encore sur le commit `6f246ed`. Il a été mis à jour vers main avec
> sauvegarde de `src`, `node --check` sur tous les modules, redémarrage et
> health gate sur `/life`. La chaîne est restée valide, et le tip est resté
> aligné avec node1 et node2.
>
> Les mises à jour passent par le manifeste signé : version, `chainId`,
> `genesisHash`, date d'expiration, sha256 et taille de chaque fichier. Trois
> releases ont été appliquées ainsi : 1.1.0, 1.2.0 et 1.3.0. L'outil copie,
> redémarre, vérifie `/life` et revient au backup automatiquement en cas
> d'échec. La clé privée de release ne quitte pas node1 ; la clé publique est
> épinglée sur chaque nœud.

## Diapositive 6 — Clôture et reste à faire (environ 1 min 30)

> Les quatre conditions de clôture sont réunies : enregistrement frais et
> signé sur chaque nœud, challenge qui prouve la possession de l'identité,
> stores réciproques, et journaux montrant des échanges réussis dans les deux
> sens.
>
> Ce qui reste ouvert, sans ambiguïté : pas de DHT ni de rendez-vous
> distribué ; la protection Sybil se limite à un plafond de huit
> enregistrements par domaine ; les trois seeds appartiennent au même
> opérateur ; l'outil de release n'a pas de déclenchement automatique ; et le
> fichier `.github/workflows/ci.yml` ne peut pas être poussé sans un jeton
> disposant du droit `workflow`.
>
> Le gossip et l'A2A restent deux canaux distincts, avec deux niveaux de
> risque et deux procédures de retour.

## Questions probables

**« Pourquoi le 403 n'était-il pas attribué plus tôt ? »**
Parce que les probes précédentes n'avaient ni accès SSH ni journaux Caddy, et
que le corps de réponse seul ne désigne pas la couche. Ici, la comparaison
local/public et le fichier Caddy ont tranché.

**« Le gossip est-il cassé ? »**
Il ne l'est plus. Le mécanisme fonctionnait déjà en local ; le blocage était
l'exposition des routes par la gateway. Les trois nœuds échangent maintenant.

**« Combien de temps pour rétablir ? »**
Avec l'accès à la configuration et aux journaux : une fenêtre courte pour
l'attribution et le changement, puis observation. Sans ces accès, le délai
dépend de qui les détient.

**« Quel est le risque principal ? »**
Exposer plus que les trois routes peer. C'est pourquoi chaque étape est
séparée, sauvegardée et vérifiée avant la suivante.
