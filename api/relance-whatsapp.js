// api/relance-whatsapp.js
// Deux rôles dans un seul endpoint (la formule Hobby de Vercel est limitée à
// 12 fonctions serverless, donc on regroupe) :
//
//  1) ROBOT (ancien) : fournit la liste des clients à notifier aujourd'hui, avec
//     le message déjà rédigé. Le robot n'héberge ainsi AUCUNE clé de base.
//       GET  ?cle=SECRET              -> { ok, date, total, clients:[{id,nom,telephone,jours,message}] }
//       POST ?cle=SECRET  {ids:[...]} -> marque relance_le = aujourd'hui pour ces clients
//
//  2) ENVOI OFFICIEL (nouveau) : envoie directement les rappels via l'API
//     WhatsApp officielle (YCloud) avec des modèles Meta approuvés. Remplace
//     l'envoi par le robot whatsapp-web.js.
//       GET  ?cle=SECRET&envoyer=1        -> envoie les rappels du jour et marque relance_le
//            &dry=1   : simulation (n'envoie rien, montre qui recevrait quoi)
//            &id=<id> : limite à un seul client (test ; ignore l'anti-doublon)
//
//     Calendrier (diff = date_exp − aujourd'hui, en jours) :
//       diff =  4 -> rappel_abonnement_long (nom, date, code)
//       diff =  2 -> rappel_2jours          (nom, code)
//       diff =  1 -> rappel_veille          (nom, code)
//       diff =  0 -> rappel_jourj           (nom, code)
//       diff = -2 -> rappel_expire          (nom, code)
//     Les autres jours : aucun envoi. Déclenchement prévu : 1×/jour à 9h.
//
// Fenêtre « liste robot » = J à J+4 (on ne liste pas les expirés). Fenêtre
// « envoi officiel » = J−2 à J+4 (pour inclure le rappel « déjà expiré » à J+2).
//
// Lomé = UTC+0 toute l'année : tous les calculs de date se font en UTC, ce qui
// correspond à l'heure locale togolaise.

import { SUPABASE_URL, sbHeaders, envError, sleep } from "./_lib.js";

const CLE_ROBOT = process.env.ROBOT_WHATSAPP_CLE;
const CLE_CRON = process.env.RELANCE_CRON_SECRET;
const FENETRE_JOURS = 4; // de J (expire aujourd'hui) à J+4 inclus (liste robot)

// --- API officielle (YCloud) ---
const YCLOUD_API_KEY = process.env.YCLOUD_APESPOT_API_KEY;
// Numéro expéditeur APESPOT (chiffres seuls). Surchargable par variable d'env.
const NUMERO_APESPOT = (process.env.WHATSAPP_NUMERO_APESPOT || "22892285325").replace(/[^\d]/g, "");
const LANGUE = "fr";

function pad(n) { return String(n).padStart(2, "0"); }
function ymd(d) { return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; }

function fmtDateFr(dateExp) {
  const d = new Date(dateExp + "T00:00:00Z");
  if (isNaN(d.getTime())) return dateExp;
  return `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`;
}

function joursRestants(dateExp, today) {
  const exp = new Date(dateExp + "T00:00:00Z");
  return Math.round((exp - today) / 86400000);
}

function greeting(h) { return (h >= 18 || h < 5) ? "Bonsoir" : "Bonjour"; }

// Même règle que l'app (normalizePhone) : chiffres seuls ; un numéro local
// togolais à 8 chiffres reçoit l'indicatif 228.
function normalizePhone(raw) {
  let d = (raw || "").replace(/[^\d]/g, "");
  if (!d) return "";
  if (d.startsWith("00")) d = d.slice(2);
  if (d.length === 8) return "228" + d;
  return d;
}

// Reproduit buildWaMessage() de src/App.jsx pour un envoi identique (mode robot).
function buildMessage(c, jours, h) {
  const dateTxt = fmtDateFr(c.date_exp);
  let statusLines;
  if (jours < 0) {
    statusLines = `Votre abonnement WiFi APESPOT a *expiré le ${dateTxt}*\nMerci de renouveler pour rétablir votre connexion.`;
  } else if (jours === 0) {
    statusLines = `Votre abonnement WiFi APESPOT *expire aujourd'hui* (${dateTxt})\nMerci de renouveler rapidement pour éviter une coupure.`;
  } else {
    statusLines = `Votre abonnement WiFi APESPOT expire le *${dateTxt}* (dans ${jours} jour${jours > 1 ? "s" : ""})\nMerci de prévoir le renouvellement.`;
  }
  const closing = "Accède à ton espace pour payer ou soumettre une réclamation";
  const codeLine = c.access_code ? `TON CODE : ${c.access_code}` : "(demande ton code à APESPOT WI-FI)";
  return [
    `${greeting(h)} ${c.nom}`,
    ``,
    statusLines,
    ``,
    `Click sur : `,
    ``,
    `https://apespot-wifi.vercel.app`,
    ``,
    `Vas sur *client* `,
    ``,
    codeLine,
    ``,
    closing,
  ].join("\n");
}

// --- Envoi officiel : choix du modèle Meta selon le nombre de jours. ---
// Renvoie { name, params } (params dans l'ordre {{1}},{{2}},{{3}}) ou null.
function choisirModele(c, diff) {
  const nom = (c.nom || "client").trim();
  const code = (c.access_code || "votre code").trim();
  const date = fmtDateFr(c.date_exp);
  if (diff === 4) return { name: "rappel_abonnement_long", params: [nom, date, code] };
  if (diff === 2) return { name: "rappel_2jours", params: [nom, code] };
  if (diff === 1) return { name: "rappel_veille", params: [nom, code] };
  if (diff === 0) return { name: "rappel_jourj", params: [nom, code] };
  if (diff === -2) return { name: "rappel_expire", params: [nom, code] };
  return null;
}

// Appel API YCloud : envoie un message modèle WhatsApp.
async function envoyerModele(to, modele) {
  const corps = {
    from: NUMERO_APESPOT,
    to,
    type: "template",
    template: {
      name: modele.name,
      language: { code: LANGUE },
      components: [
        { type: "body", parameters: modele.params.map((t) => ({ type: "text", text: String(t) })) },
      ],
    },
  };
  const res = await fetch("https://api.ycloud.com/v2/whatsapp/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-API-Key": YCLOUD_API_KEY },
    body: JSON.stringify(corps),
  });
  const txt = await res.text().catch(() => "");
  if (!res.ok) throw new Error(`YCloud ${res.status} ${txt}`.slice(0, 300));
  return txt;
}

async function marquerRelance(id, todayStr) {
  await fetch(`${SUPABASE_URL}/rest/v1/wifi_clients?id=eq.${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: sbHeaders({ Prefer: "return=minimal" }),
    body: JSON.stringify({ relance_le: todayStr }),
  }).catch(() => {});
}

// Mode envoi officiel (YCloud). Renvoie un récapitulatif JSON.
async function modeEnvoiOfficiel(req, res, today, todayStr) {
  if (!YCLOUD_API_KEY) {
    res.status(500).json({ ok: false, error: "YCLOUD_APESPOT_API_KEY manquante sur Vercel." });
    return;
  }
  const dry = req.query && (req.query.dry === "1" || req.query.dry === "true");
  const seulId = (req.query && req.query.id) || null;

  const min = ymd(new Date(today.getTime() - 2 * 86400000)); // jusqu'à J+2 après expiration
  const max = ymd(new Date(today.getTime() + 4 * 86400000)); // jusqu'à J−4 avant

  let path =
    `wifi_clients?select=id,nom,telephone,date_exp,access_code,relance_le` +
    `&date_exp=gte.${min}&date_exp=lte.${max}` +
    `&or=(relance_le.is.null,relance_le.lt.${todayStr})`;
  if (seulId) {
    path = `wifi_clients?select=id,nom,telephone,date_exp,access_code,relance_le&id=eq.${encodeURIComponent(seulId)}`;
  }

  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { headers: sbHeaders() });
  if (!r.ok) {
    const t = await r.text().catch(() => "");
    res.status(500).json({ ok: false, error: `lecture ${r.status} ${t}` });
    return;
  }
  const rows = (await r.json().catch(() => [])) || [];

  const resultats = [];
  let envoyes = 0, ignores = 0, echecs = 0;
  for (const c of rows) {
    const tel = normalizePhone(c.telephone);
    const diff = joursRestants(c.date_exp, today);
    const modele = choisirModele(c, diff);
    if (!tel || !modele) { ignores++; continue; }
    if (!seulId && c.relance_le === todayStr) { ignores++; continue; } // déjà relancé aujourd'hui

    if (dry) {
      resultats.push({ nom: c.nom, tel, diff, modele: modele.name, params: modele.params, simulation: true });
      envoyes++;
      continue;
    }
    try {
      await envoyerModele(tel, modele);
      await marquerRelance(c.id, todayStr);
      resultats.push({ nom: c.nom, tel, diff, modele: modele.name, ok: true });
      envoyes++;
    } catch (e) {
      resultats.push({ nom: c.nom, tel, diff, modele: modele.name, erreur: e.message });
      echecs++;
    }
    await sleep(500); // petite pause entre deux envois
  }

  res.status(200).json({ ok: true, mode: "envoi", date: todayStr, total: rows.length, envoyes, ignores, echecs, dry: !!dry, resultats });
}

export default async (req, res) => {
  const err = envError();
  if (err) { res.status(500).json({ ok: false, error: err }); return; }

  // Autorisation fail-closed : il faut la clé du robot (ou, à défaut, celle du
  // cron existant). Sans clé configurée côté serveur, on refuse tout.
  const cle = (req.query && req.query.cle) || "";
  const autorise = (CLE_ROBOT && cle === CLE_ROBOT) || (CLE_CRON && cle === CLE_CRON);
  if (!autorise) {
    res.status(401).json({ ok: false, error: "Non autorisé." });
    return;
  }

  const now = new Date();
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const todayStr = ymd(today);

  // Mode envoi officiel (YCloud) : ?envoyer=1
  if (req.query && (req.query.envoyer === "1" || req.query.envoyer === "true")) {
    await modeEnvoiOfficiel(req, res, today, todayStr);
    return;
  }

  // POST : marque les clients comme relancés aujourd'hui (robot).
  if (req.method === "POST") {
    let body = req.body;
    if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = null; } }
    const ids = (body && Array.isArray(body.ids)) ? body.ids.filter((x) => x != null) : [];
    if (ids.length === 0) { res.status(200).json({ ok: true, marques: 0 }); return; }
    const liste = ids.map((x) => encodeURIComponent(x)).join(",");
    const r = await fetch(`${SUPABASE_URL}/rest/v1/wifi_clients?id=in.(${liste})`, {
      method: "PATCH",
      headers: sbHeaders({ Prefer: "return=minimal" }),
      body: JSON.stringify({ relance_le: todayStr }),
    });
    if (!r.ok) {
      const t = await r.text().catch(() => "");
      res.status(500).json({ ok: false, error: `maj ${r.status} ${t}` });
      return;
    }
    res.status(200).json({ ok: true, marques: ids.length });
    return;
  }

  // GET : liste des clients à notifier aujourd'hui (robot).
  const fin = ymd(new Date(today.getTime() + FENETRE_JOURS * 86400000));
  const path =
    `wifi_clients?select=id,nom,telephone,date_exp,access_code` +
    `&date_exp=gte.${todayStr}&date_exp=lte.${fin}` +
    `&or=(relance_le.is.null,relance_le.lt.${todayStr})`;
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { headers: sbHeaders() });
  if (!r.ok) {
    const t = await r.text().catch(() => "");
    res.status(500).json({ ok: false, error: `lecture ${r.status} ${t}` });
    return;
  }
  const rows = (await r.json().catch(() => [])) || [];
  const h = now.getUTCHours();
  const clients = [];
  for (const c of rows) {
    const tel = normalizePhone(c.telephone);
    if (!tel) continue; // pas de numéro valide → on ne peut pas envoyer
    const jours = joursRestants(c.date_exp, today);
    clients.push({ id: c.id, nom: c.nom, telephone: tel, jours, message: buildMessage(c, jours, h) });
  }
  res.status(200).json({ ok: true, date: todayStr, total: clients.length, clients });
};
