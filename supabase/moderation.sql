-- Fielder — « modérateur des saisies » : lecture des saisies récentes pour l'analyse automatique
-- À coller dans Supabase : SQL Editor → New query → Run (une seule fois, relançable).
--
-- LECTURE SEULE. Renvoie les saisies (buts / corrections) des N dernières heures (8 jours par défaut, 14 max).
-- Ce sont exactement les données que tout téléphone connecté peut déjà lire dans l'app (score_events) :
-- identifiant anonyme du téléphone, match, équipe, minute, n° de but. Aucun jeton de notif, aucune position.
-- Le résultat de l'analyse est CHIFFRÉ avant d'être publié (clé secrète STATUS_KEY).

create or replace function public.fielder_moderation(hours int default 192)
returns json
language sql stable security definer set search_path = public as $$
  select coalesce(json_agg(e order by e.id), '[]'::json)
  from (
    select id, match_id, user_id, kind, team, number, minute, seq, created_at
    from score_events
    where created_at > now() - make_interval(hours => least(greatest(coalesce(hours, 192), 1), 336))
  ) e;
$$;

revoke all on function public.fielder_moderation(int) from public;
grant execute on function public.fielder_moderation(int) to anon, authenticated;

-- Vérification : doit afficher [] (aucune saisie pendant la trêve) ou une liste de saisies
select public.fielder_moderation(192);
