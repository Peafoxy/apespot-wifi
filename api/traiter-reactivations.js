// api/traiter-reactivations.js
// Traitement des RÉACTIVATIONS PROGRAMMÉES.
// Un administrateur programme, depuis la fiche d'un client, une réactivation à
// une date future (ex. le 05/12). Ce point serveur est appelé chaque jour à 4h
// (heure de Lomé = UTC) par un planificateur Supabase pg_cron. Pour chaque
// réactivation arrivée à échéance (date <= aujourd'hui, encore « en_attente »), il :
//   - prolonge l'abonnement du client (+1 mois, même règle que l'app),
//   - enregistre le paiement dans la caisse (daté du jour J),
//   - dépose le message WhatsApp de confirmation dans la file d'envoi (outbox)
//     — le robot l'enverra au client,
//   - trace l'action dans le journal,
//   - marque la réactivation comme « fait ».
//
// Rien ne dépend du PC/robot pour la réactivation elle-même : tout se fait côté
// serveur. Le robot ne sert qu'à poster le message de confirmation au client.
//
//   GET|POST ?cle=<RELANCE_CRON_SECRET>  -> { ok, traites, details:[...] }
//
// Lomé = UTC+0.

import { SUPABASE_URL, sbHeaders, envError } from "./_lib.js";

const CLE_CRON = process.env.RELANCE_CRON_SECRET;
const CLE_ROBOT = process.env.ROBOT_WHATSAPP_CLE;

function pad(n) { return String(n).padStart(2, "0"); }
function todayStrUTC() {
  const t = new Date();
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}
function fmtDateFr(dateExp) {
  if (!dateExp) return "—";
  const d = new Date(dateExp + "T00:00:00Z");
  if (isNaN(d.getTime())) return dateExp;
  return `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`;
}
function greeting() {
  const h = new Date().getUTCHours();
  return (h >= 18 || h < 5) ? "Bonsoir" : "Bonjour";
}
function normalizePhone(raw) {
  let d = (raw || "").replace(/[^\d]/g, "");
  if (!d) return "";
  if (d.startsWith("00")) d = d.slice(2);
  if (d.length === 8) return "228" + d;
  return d;
}
function estExpire(dateExp, today) {
  if (!dateExp) return true;
  return dateExp < today;
}
function addOneMonthClamped(dateStr) {
  const d = new Date(dateStr + "T00:00:00Z");
  const day = d.getUTCDate();
  const totalMonths = d.getUTCFullYear() * 12 + d.getUTCMonth() + 1;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = totalMonths % 12;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const newDay = Math.min(day, lastDay);
  const nd = new Date(Date.UTC(targetYear, targetMonth, newDay));
  return `${nd.getUTCFullYear()}-${pad(nd.getUTCMonth() + 1)}-${pad(nd.getUTCDate())}`;
}
// Même règle que l'app : abonnement encore valide -> on prolonge depuis l'échéance ;
// expiré -> depuis aujourd'hui. Au jour J d'une réactivation programmée, le client
// est en principe expiré, donc la base est « aujourd'hui ».
function nouvelleEcheance(currentDateExp, today) {
  if (!currentDateExp) return addOneMonthClamped(today);
  const base = estExpire(currentDateExp, today) ? today : currentDateExp;
  return addOneMonthClamped(base);
}

function messageClient(c, newExp) {
  const dateFr = fmtDateFr(newExp);
  const codeLine = c.access_code ? `TON CODE : ${c.access_code}` : "(demande ton code à APESPOT WI-FI)";
  return [
    `${greeting()} ${c.nom}`,
    ``,
    `Votre abonnement WiFi APESPOT a été *réactivé* ✅`,
    `Il est valable jusqu'au *${dateFr}*.`,
    ``,
    `Merci de votre confiance !`,
    ``,
    `Accède à ton espace :`,
    `https://apespot-wifi.vercel.app`,
    ``,
    codeLine,
  ].join("\n");
}

async function lire(path) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { headers: sbHeaders() });
  if (!r.ok) throw new Error(`lecture ${path} — ${r.status} ${await r.text().catch(() => "")}`);
  return (await r.json().catch(() => [])) || [];
}

export default async (req, res) => {
  const err = envError();
  if (err) { res.status(500).json({ ok: false, error: err }); return; }

  const cle = (req.query && req.query.cle) || "";
  const autorise = (CLE_CRON && cle === CLE_CRON) || (CLE_ROBOT && cle === CLE_ROBOT);
  if (!autorise) { res.status(401).json({ ok: false, error: "Non autorisé." }); return; }

  const today = todayStrUTC();
  const nowIso = new Date().toISOString();

  try {
    // Réactivations arrivées à échéance et encore en attente.
    const dues = await lire(
      `wifi_reactivations_programmees?statut=eq.en_attente&date_prevue=lte.${today}&select=*&order=date_prevue.asc`
    );

    const details = [];
    let traites = 0;

    for (const rp of dues) {
      try {
        // 1) Retrouve le client (par id, sinon par nom).
        let clients = [];
        if (rp.client_id) {
          clients = await lire(`wifi_clients?id=eq.${encodeURIComponent(rp.client_id)}&select=id,nom,telephone,date_exp,access_code`);
        }
        if (clients.length === 0 && rp.client_nom) {
          clients = await lire(`wifi_clients?nom=eq.${encodeURIComponent(rp.client_nom)}&select=id,nom,telephone,date_exp,access_code`);
        }
        const c = clients[0];
        if (!c) {
          // Client introuvable (supprimé ?) : on clôt la réactivation en échec.
          await fetch(`${SUPABASE_URL}/rest/v1/wifi_reactivations_programmees?id=eq.${encodeURIComponent(rp.id)}`, {
            method: "PATCH",
            headers: sbHeaders({ Prefer: "return=minimal" }),
            body: JSON.stringify({ statut: "echec", fait_at: nowIso }),
          }).catch(() => {});
          details.push({ id: rp.id, client: rp.client_nom, statut: "echec", raison: "client introuvable" });
          continue;
        }

        const montant = Number(rp.montant) || 0;
        const mode = rp.mode || "Cash";
        const creePar = rp.cree_par || "Programmation";
        const newExp = nouvelleEcheance(c.date_exp, today);

        // 2) Enregistre le paiement dans la caisse (daté du jour J). equipe_alertee=true :
        //    action planifiée et automatique, pas d'alerte équipe surprise à 4h.
        const payRes = await fetch(`${SUPABASE_URL}/rest/v1/wifi_payments`, {
          method: "POST",
          headers: sbHeaders({ Prefer: "return=representation" }),
          body: JSON.stringify({
            client_nom: c.nom,
            montant,
            mode,
            date: today,
            new_expiration: newExp,
            note: "Réabonnement programmé",
            encaisse_par: creePar,
            equipe_alertee: true,
          }),
        });
        if (!payRes.ok) throw new Error(`paiement ${payRes.status} ${await payRes.text().catch(() => "")}`);
        const payArr = await payRes.json().catch(() => []);
        const paiementId = (Array.isArray(payArr) && payArr[0] && payArr[0].id) ? payArr[0].id : null;

        // 3) Prolonge l'abonnement du client (pppoe-sync le réactivera sur le serveur).
        const cliRes = await fetch(`${SUPABASE_URL}/rest/v1/wifi_clients?id=eq.${encodeURIComponent(c.id)}`, {
          method: "PATCH",
          headers: sbHeaders({ Prefer: "return=minimal" }),
          body: JSON.stringify({
            date_exp: newExp,
            previous_date_exp: c.date_exp || null,
            renewed_at: nowIso,
            renewed_by: creePar,
          }),
        });
        if (!cliRes.ok) throw new Error(`maj client ${cliRes.status} ${await cliRes.text().catch(() => "")}`);

        // 3bis) Résout toute demande de paiement EN ATTENTE de ce client.
        await fetch(`${SUPABASE_URL}/rest/v1/wifi_payment_requests?client_nom=eq.${encodeURIComponent(c.nom)}&status=eq.pending`, {
          method: "PATCH",
          headers: sbHeaders({ Prefer: "return=minimal" }),
          body: JSON.stringify({ status: "accepted" }),
        }).catch(() => {});

        // 4) Dépose le message de confirmation dans la file d'envoi (le robot l'enverra).
        const tel = normalizePhone(c.telephone);
        if (tel) {
          await fetch(`${SUPABASE_URL}/rest/v1/wifi_outbox`, {
            method: "POST",
            headers: sbHeaders({ Prefer: "return=minimal" }),
            body: JSON.stringify({
              telephone: tel,
              nom: c.nom,
              message: messageClient(c, newExp),
              contexte: "reabo_programme",
              statut: "en_attente",
              cree_par: creePar,
            }),
          }).catch(() => {});
        }

        // 5) Journal d'activité.
        await fetch(`${SUPABASE_URL}/rest/v1/wifi_activity_log`, {
          method: "POST",
          headers: sbHeaders({ Prefer: "return=minimal" }),
          body: JSON.stringify({
            actor_nom: creePar,
            actor_role: "admin",
            action: "reactivation_programmee",
            details: `Réactivation programmée de "${c.nom}" · ${montant} F (${mode}) · abonnement jusqu'au ${fmtDateFr(newExp)}`,
          }),
        }).catch(() => {});

        // 6) Marque la réactivation comme faite.
        await fetch(`${SUPABASE_URL}/rest/v1/wifi_reactivations_programmees?id=eq.${encodeURIComponent(rp.id)}`, {
          method: "PATCH",
          headers: sbHeaders({ Prefer: "return=minimal" }),
          body: JSON.stringify({ statut: "fait", fait_at: nowIso, paiement_id: paiementId }),
        });

        traites += 1;
        details.push({ id: rp.id, client: c.nom, statut: "fait", newExpiration: newExp });
      } catch (e) {
        details.push({ id: rp.id, client: rp.client_nom, statut: "erreur", raison: String(e) });
      }
    }

    res.status(200).json({ ok: true, total: dues.length, traites, details });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e) });
  }
};
