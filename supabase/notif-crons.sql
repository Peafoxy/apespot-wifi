-- ============================================================================
-- APESPOT WI-FI — Planification des notifications WhatsApp (pg_cron)
-- ============================================================================
-- Toutes les notifications WhatsApp partent d'une FILE (table wifi_outbox et
-- quelques tables d'événements) que l'application remplit, puis qu'un cron
-- draine en appelant /api/relance-whatsapp (la clé YCloud reste côté serveur).
--
-- ⚠️ HISTORIQUE / PERFORMANCE
--   Auparavant, SIX crons séparés sondaient l'endpoint CHACUN toutes les 2–3 min
--   (notif=bonus, recu, alertes, relance, bienvenue, depenses) : ~170 appels/
--   heure, presque toujours « rien à envoyer ». C'était le 1er poste de CPU
--   Fluid du projet sur Vercel.
--   Ils sont désormais REMPLACÉS par UN SEUL cron (?notif=tout) qui enchaîne les
--   six traitements en une seule invocation → ~30 appels/heure (−82 %), sans
--   ralentir les notifications. Ne PAS recréer les six crons séparés.
--
-- À exécuter UNE FOIS dans le SQL Editor de Supabase. Sans effet si déjà fait.
-- ============================================================================

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- ⚠️ AVANT D'EXÉCUTER, remplacer <SECRET> par exactement la même chaîne que la
--    variable d'environnement RELANCE_CRON_SECRET (ou ROBOT_WHATSAPP_CLE) sur
--    Vercel. NE JAMAIS committer la vraie valeur dans ce dépôt.

-- ---- 1. Si les six anciens crons existent encore, les retirer ---------------
-- (sans erreur s'ils sont déjà absents)
do $cleanup$
begin
  perform cron.unschedule(j) from (values
    ('apespot-notif-bonus'), ('apespot-notif-recu'), ('apespot-notif-alertes'),
    ('apespot-notif-relance'), ('apespot-notif-bienvenue'), ('apespot-notif-depenses')
  ) as t(j)
  where exists (select 1 from cron.job where jobname = t.j);
end
$cleanup$;

-- ---- 2. Le cron unique consolidé : toutes les 2 min -------------------------
select cron.schedule(
  'apespot-notif-tout',
  '*/2 * * * *',
  $$select net.http_get(url := 'https://apespot-wifi.vercel.app/api/relance-whatsapp?notif=tout&cle=<SECRET>')$$
);

-- ---- Les autres crons APESPOT (pour mémoire, inchangés) ---------------------
-- apespot-relance-activite       '*/10 * * * *'  -> /api/relance-activite  (rappels push au personnel)
-- apespot-traiter-reactivations  '0 4 * * *'     -> /api/reactiver?job=programmees
-- apespot-rappels-whatsapp       '0 8,10,14 * * *' -> /api/relance-whatsapp?envoyer=1 (rappels d'échéance)

-- ---- Commandes utiles -------------------------------------------------------
-- Voir les tâches planifiées :   select jobid, schedule, jobname, active from cron.job order by jobid;
-- Voir les dernières exécutions : select * from cron.job_run_details order by start_time desc limit 20;
-- Voir la réponse HTTP d'un appel pg_net : select id, status_code, left(content,500) from net._http_response order by id desc limit 5;
-- Arrêter le cron :              select cron.unschedule('apespot-notif-tout');
-- ============================================================================
