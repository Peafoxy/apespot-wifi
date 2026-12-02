-- ============================================================================
-- APESPOT WI-FI — Réactivations programmées (réabonnement automatique)
-- ============================================================================
-- Depuis la fiche d'un client, un administrateur programme une réactivation à
-- une date future (ex. le 05/12). Chaque jour à 4h (heure de Lomé = UTC), un
-- planificateur appelle /api/reactiver?job=programmees qui, pour chaque réactivation
-- arrivée à échéance : prolonge l'abonnement (+1 mois), enregistre le paiement
-- dans la caisse (daté du jour J), dépose le message de confirmation dans la
-- file d'envoi (le robot l'envoie au client), puis marque la réactivation faite.
--
-- Tout se passe côté serveur : la réactivation a lieu même si le PC/robot est
-- éteint le jour J (le robot ne sert qu'à poster le message au client).
-- À exécuter UNE FOIS dans le SQL Editor de Supabase.
-- ============================================================================

-- ---- 1. Table des réactivations programmées --------------------------------
create table if not exists public.wifi_reactivations_programmees (
  id           uuid primary key default gen_random_uuid(),
  client_id    uuid,
  client_nom   text not null,
  telephone    text,
  date_prevue  date not null,            -- jour J de la réactivation
  montant      numeric not null,          -- enregistré dans la caisse le jour J
  mode         text default 'Cash',       -- Cash / Mix by Yas / Flooz
  statut       text not null default 'en_attente', -- en_attente | fait | echec
  cree_par     text,                      -- admin ayant programmé (encaisseur)
  created_at   timestamptz default now(),
  fait_at      timestamptz,
  paiement_id  uuid                        -- paiement créé le jour J
);

-- Le cron lit les réactivations dues (en attente, date <= aujourd'hui).
create index if not exists idx_react_prog_statut_date
  on public.wifi_reactivations_programmees (statut, date_prevue);

-- Même régime de sécurité que les autres tables wifi_* : RLS activé, aucun
-- droit pour anon / authenticated. Seul le serveur (service_role) y accède.
-- Côté application, la table est réservée à l'ADMINISTRATEUR (api/db.js).
alter table public.wifi_reactivations_programmees enable row level security;
revoke all on table public.wifi_reactivations_programmees from anon, authenticated;

-- ---- 2. Planification quotidienne à 4h (pg_cron + pg_net) ------------------
create extension if not exists pg_cron;
create extension if not exists pg_net;

-- ⚠️ Remplacer <VOTRE-DOMAINE> et <RELANCE_CRON_SECRET> (même secret que la
--    variable d'environnement Vercel RELANCE_CRON_SECRET).
-- '0 4 * * *' = tous les jours à 4h UTC (= 4h à Lomé).
-- NB : le traitement est intégré à /api/reactiver (paramètre job=programmees)
--      pour rester sous la limite de 12 fonctions serverless du plan Hobby.
select cron.schedule(
  'apespot-traiter-reactivations',
  '0 4 * * *',
  $$
  select net.http_get(
    url := 'https://<VOTRE-DOMAINE>/api/reactiver?cle=<RELANCE_CRON_SECRET>&job=programmees'
  );
  $$
);

-- ---- Commandes utiles ------------------------------------------------------
-- Voir les tâches planifiées :   select * from cron.job;
-- Dernières exécutions :         select * from cron.job_run_details order by start_time desc limit 20;
-- Déclencher à la main :         select net.http_get(url := 'https://<VOTRE-DOMAINE>/api/reactiver?cle=<RELANCE_CRON_SECRET>&job=programmees');
-- Arrêter :                      select cron.unschedule('apespot-traiter-reactivations');
-- ============================================================================
