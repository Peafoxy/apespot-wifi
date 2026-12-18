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
// Secret dédié au webhook entrant (que l'on met dans l'URL configurée chez
// YCloud). Isolé des clés du cron pour ne pas confier celles-ci à un tiers.
const CLE_WEBHOOK = process.env.WHATSAPP_WEBHOOK_SECRET;
const FENETRE_JOURS = 4; // de J (expire aujourd'hui) à J+4 inclus (liste robot)

// --- API officielle (YCloud) ---
const YCLOUD_API_KEY = process.env.YCLOUD_APESPOT_API_KEY;
// Numéro expéditeur APESPOT (chiffres seuls). Surchargable par variable d'env.
const NUMERO_APESPOT = (process.env.WHATSAPP_NUMERO_APESPOT || "22892285325").replace(/[^\d]/g, "");
const LANGUE = "fr";
// Modèle Meta du reçu de réabonnement (en-tête Document = PDF, corps {{1}}=nom).
const MODELE_RECU = process.env.MODELE_RECU || "recu_reabonnement";
// Modèle d'annonce aux autres admins ({{1}}=auteur,{{2}}=client,{{3}}=date,{{4}}=montant,{{5}}=mode).
const MODELE_ANNONCE = process.env.MODELE_ANNONCE || "annonce_reabo_admin";
// Modèle de prolongation/bonus ({{1}}=nom, {{2}}=durée du bonus, {{3}}=date).
const MODELE_BONUS = process.env.MODELE_BONUS || "bonus_offert";
// Modèle d'activation nouveau client ({{1}}=nom, {{2}}=offre, {{3}}=date, {{4}}=code).
// NB : nom du modèle validé côté YCloud = "activation_abonnement" (sans "s").
const MODELE_ACTIVATION = process.env.MODELE_ACTIVATION || "activation_abonnement";
// Modèles dépenses : alerte à l'admin principal, et décision à l'initiateur.
const MODELE_ALERTE_DEPENSE = process.env.MODELE_ALERTE_DEPENSE || "alerte_depense";
const MODELE_DEPENSE_OK = process.env.MODELE_DEPENSE_OK || "depense_validee";
const MODELE_DEPENSE_REJET = process.env.MODELE_DEPENSE_REJET || "depense_rejetee";
// Base de l'app, pour les appels internes aux autres endpoints (reactiver, etc.).
const APP_URL = (process.env.APP_URL || "https://apespot-wifi.vercel.app").replace(/\/+$/, "");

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
  // J-3 (diff === 3) : aucun message envoyé au client.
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

// ===========================================================================
// COMMANDES ENTRANTES (webhook YCloud) : ?webhook=1
// Remplace l'écoute des messages par le robot whatsapp-web.js. Le compte YCloud
// envoie ici les messages reçus sur TOUS ses numéros : on ne traite que ceux
// destinés au numéro APESPOT, et seuls les administrateurs (vérifié côté serveur
// par reactiver / depenses-validation) sont obéis. Les réponses à l'admin sont
// en texte libre (autorisé : l'admin vient d'écrire, fenêtre 24h ouverte).
// ===========================================================================
const PENDING_TTL_MIN = 10;

async function envoyerTexte(to, body) {
  const corps = { from: NUMERO_APESPOT, to, type: "text", text: { body: String(body).slice(0, 4000) } };
  try {
    const res = await fetch("https://api.ycloud.com/v2/whatsapp/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": YCLOUD_API_KEY },
      body: JSON.stringify(corps),
    });
    if (!res.ok) console.error("YCloud texte", res.status, (await res.text().catch(() => "")).slice(0, 200));
  } catch (e) { console.error("YCloud texte err", e.message); }
}

// Téléverse le reçu PDF (base64) dans le bucket privé "receipts" et renvoie une
// URL signée (1h) que Meta ira récupérer pour la pièce jointe du modèle.
async function uploadRecu(pdfBase64, pdfNom) {
  const octets = Buffer.from(pdfBase64, "base64");
  const safe = (pdfNom || "recu.pdf").replace(/[^A-Za-z0-9._-]+/g, "-");
  const chemin = `wa-${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${safe}`;
  const up = await fetch(`${SUPABASE_URL}/storage/v1/object/receipts/${encodeURIComponent(chemin)}`, {
    method: "POST",
    headers: sbHeaders({ "Content-Type": "application/pdf", "x-upsert": "true" }),
    body: octets,
  });
  if (!up.ok) throw new Error(`upload reçu ${up.status} ${(await up.text().catch(() => "")).slice(0, 150)}`);
  const sg = await fetch(`${SUPABASE_URL}/storage/v1/object/sign/receipts/${encodeURIComponent(chemin)}`, {
    method: "POST",
    headers: sbHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ expiresIn: 3600 }),
  });
  if (!sg.ok) throw new Error(`signature reçu ${sg.status}`);
  const d = await sg.json().catch(() => ({}));
  if (!d.signedURL) throw new Error("URL signée absente");
  return `${SUPABASE_URL}/storage/v1${d.signedURL}`;
}

// Envoie au client le modèle "reçu de réabonnement" avec le PDF en pièce jointe.
async function envoyerRecuClient(to, nom, dateFr, pdfBase64, pdfNom) {
  const lien = await uploadRecu(pdfBase64, pdfNom);
  const corps = {
    from: NUMERO_APESPOT,
    to,
    type: "template",
    template: {
      name: MODELE_RECU,
      language: { code: LANGUE },
      components: [
        { type: "header", parameters: [{ type: "document", document: { link: lien, filename: pdfNom || "recu.pdf" } }] },
        // {{1}} = nom du client, {{2}} = nouvelle date d'échéance.
        { type: "body", parameters: [
          { type: "text", text: String(nom || "client") },
          { type: "text", text: String(dateFr || "") },
        ] },
      ],
    },
  };
  const res = await fetch("https://api.ycloud.com/v2/whatsapp/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-API-Key": YCLOUD_API_KEY },
    body: JSON.stringify(corps),
  });
  if (!res.ok) throw new Error(`YCloud reçu ${res.status} ${(await res.text().catch(() => "")).slice(0, 200)}`);
}

// Montant "2000" -> "2 000" (séparateur de milliers, sans dépendre de la locale).
function fmtMontant(n) { return String(Number(n) || 0).replace(/\B(?=(\d{3})+(?!\d))/g, " "); }

// Annonce du réabonnement aux autres admins via le modèle annonce_reabo_admin.
// Renvoie le nombre d'admins effectivement notifiés.
async function envoyerAnnonceAdmins(destinataires, auteur, client, dateFr, montant, mode) {
  let n = 0;
  for (const d of (destinataires || [])) {
    const tel = normalizePhone(d && d.telephone);
    if (!tel) continue;
    try {
      await envoyerModele(tel, {
        name: MODELE_ANNONCE,
        params: [auteur || "Un administrateur", client || "", dateFr || "", fmtMontant(montant), mode || "Mix by Yas"],
      });
      n++;
    } catch (e) { console.error("annonce admin", tel, e.message); }
    await sleep(300);
  }
  return n;
}

// Formate la durée d'un bonus : quantité + unité, ex. "3 jours", "1 semaine".
function dureeBonus(quantite, unite) {
  const q = Number(quantite) || 0;
  const u = unite || "jour";
  const pluriel = (q > 1 && u !== "mois") ? "s" : "";
  return `${q} ${u}${pluriel}`;
}

async function marquerBonus(id) {
  await fetch(`${SUPABASE_URL}/rest/v1/wifi_bonus?id=eq.${encodeURIComponent(id)}`, {
    method: "PATCH", headers: sbHeaders({ Prefer: "return=minimal" }),
    body: JSON.stringify({ wa_notifie_le: new Date().toISOString() }),
  }).catch(() => {});
}

// Mode cron : envoie le modèle bonus_offert pour les nouveaux bonus non notifiés.
async function modeNotifBonus(req, res) {
  if (!YCLOUD_API_KEY) { res.status(500).json({ ok: false, error: "YCLOUD_APESPOT_API_KEY manquante." }); return; }
  const r = await fetch(
    `${SUPABASE_URL}/rest/v1/wifi_bonus?wa_notifie_le=is.null&select=id,client_id,client_nom,quantite,unite&order=created_at.asc&limit=20`,
    { headers: sbHeaders() }
  );
  if (!r.ok) { const t = await r.text().catch(() => ""); res.status(500).json({ ok: false, error: `lecture ${r.status} ${t}` }); return; }
  const rows = (await r.json().catch(() => [])) || [];
  let envoyes = 0, ignores = 0, echecs = 0;
  for (const b of rows) {
    let cli = null;
    if (b.client_id) {
      const cr = await fetch(`${SUPABASE_URL}/rest/v1/wifi_clients?id=eq.${encodeURIComponent(b.client_id)}&select=nom,telephone,date_exp`, { headers: sbHeaders() }).catch(() => null);
      if (cr && cr.ok) { const a = await cr.json().catch(() => []); cli = a && a[0]; }
    }
    const tel = normalizePhone(cli && cli.telephone);
    if (!tel) { await marquerBonus(b.id); ignores++; continue; } // pas de numéro : on marque pour ne pas boucler
    try {
      await envoyerModele(tel, {
        name: MODELE_BONUS,
        params: [cli.nom || b.client_nom || "client", dureeBonus(b.quantite, b.unite), fmtDateFr(cli.date_exp)],
      });
      await marquerBonus(b.id);
      envoyes++;
    } catch (e) { console.error("bonus", b.id, e.message); echecs++; }
    await sleep(400);
  }
  res.status(200).json({ ok: true, mode: "notif-bonus", total: rows.length, envoyes, ignores, echecs });
}

async function marquerOutboxEnvoye(id) {
  await fetch(`${SUPABASE_URL}/rest/v1/wifi_outbox?id=eq.${encodeURIComponent(id)}`, {
    method: "PATCH", headers: sbHeaders({ Prefer: "return=minimal" }),
    body: JSON.stringify({ statut: "envoye" }),
  }).catch(() => {});
}

// Mode cron : envoie les reçus de réabonnement en attente dans la file (wifi_outbox,
// lignes avec un PDF) via le modèle recu_reabonnement. Couvre les réabonnements
// faits depuis l'app et les réabonnements programmés (l'ancien rôle du robot).
async function modeNotifRecu(req, res) {
  if (!YCLOUD_API_KEY) { res.status(500).json({ ok: false, error: "YCLOUD_APESPOT_API_KEY manquante." }); return; }
  const r = await fetch(
    `${SUPABASE_URL}/rest/v1/wifi_outbox?statut=eq.en_attente&pdf_base64=not.is.null&select=id,telephone,nom,message,pdf_base64,pdf_nom&order=created_at.asc&limit=20`,
    { headers: sbHeaders() }
  );
  if (!r.ok) { const t = await r.text().catch(() => ""); res.status(500).json({ ok: false, error: `lecture ${r.status} ${t}` }); return; }
  const rows = (await r.json().catch(() => [])) || [];
  let envoyes = 0, ignores = 0, echecs = 0;
  for (const m of rows) {
    const tel = normalizePhone(m.telephone);
    if (!tel || !m.pdf_base64) { await marquerOutboxEnvoye(m.id); ignores++; continue; }
    // La date d'échéance est déjà écrite dans le message (ex. "jusqu'au 23/12/2026").
    const dateFr = ((m.message || "").match(/\d{2}\/\d{2}\/\d{4}/) || [""])[0];
    try {
      await envoyerRecuClient(tel, m.nom || "client", dateFr, m.pdf_base64, m.pdf_nom || "recu.pdf");
      await marquerOutboxEnvoye(m.id);
      envoyes++;
    } catch (e) { console.error("recu outbox", m.id, e.message); echecs++; }
    await sleep(400);
  }
  res.status(200).json({ ok: true, mode: "notif-recu", total: rows.length, envoyes, ignores, echecs });
}

// Mode cron : envoie les alertes internes à l'équipe (nouveau paiement, ticket,
// réclamation, réabonnement fiche) via les modèles officiels. Lit les événements
// auprès de /api/alertes-equipe (qui fournit modele + params + destinataires),
// envoie à chaque destinataire, puis marque les événements traités.
async function modeNotifAlertes(req, res) {
  if (!YCLOUD_API_KEY) { res.status(500).json({ ok: false, error: "YCLOUD_APESPOT_API_KEY manquante." }); return; }
  let events = [];
  try {
    const gr = await fetch(`${APP_URL}/api/alertes-equipe?cle=${encodeURIComponent(CLE_ROBOT || "")}`);
    const gd = await gr.json().catch(() => ({}));
    events = (gd && gd.events) || [];
  } catch (e) { res.status(500).json({ ok: false, error: "lecture alertes " + e.message }); return; }

  const marks = [];
  let envoyes = 0, echecs = 0;
  for (const ev of events) {
    if (!ev || !ev.modele || !Array.isArray(ev.params)) { if (ev) marks.push({ table: ev.table, id: ev.id }); continue; }
    const dests = Array.from(new Set((ev.recipients || []).map(normalizePhone).filter(Boolean)));
    let auMoinsUn = false;
    for (const tel of dests) {
      try { await envoyerModele(tel, { name: ev.modele, params: ev.params }); auMoinsUn = true; envoyes++; }
      catch (e) { console.error("alerte", ev.table, tel, e.message); echecs++; }
      await sleep(300);
    }
    // Marqué si au moins un envoi OK, ou aucun destinataire. Si tout échoue
    // (ex. modèle pas encore approuvé), on ne marque pas → nouvelle tentative.
    if (auMoinsUn || dests.length === 0) marks.push({ table: ev.table, id: ev.id });
  }
  if (marks.length) {
    await fetch(`${APP_URL}/api/alertes-equipe?cle=${encodeURIComponent(CLE_ROBOT || "")}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ marks }),
    }).catch(() => {});
  }
  res.status(200).json({ ok: true, mode: "notif-alertes", events: events.length, envoyes, echecs, marques: marks.length });
}

// Choisit le modèle de rappel pour une relance manuelle, selon le nombre de
// jours avant/après expiration. Réutilise les modèles de rappel déjà approuvés.
function choisirRappelManuel(diff, nom, dateFr, code) {
  const n = nom || "client", c = code || "votre code", d = dateFr || "";
  if (diff == null) return null;        // pas de date exploitable : rien à envoyer
  if (diff === 3) return null;          // J-3 : aucun message (règle APESPOT)
  if (diff === 4) return { name: "rappel_abonnement_long", params: [n, d, c] };
  if (diff === 2) return { name: "rappel_2jours", params: [n, c] };
  if (diff === 1) return { name: "rappel_veille", params: [n, c] };
  if (diff === 0) return { name: "rappel_jourj", params: [n, c] };
  if (diff < 0) return { name: "rappel_expire", params: [n, c] };
  return { name: "relance_a_jour", params: [n, d, c] }; // client à jour (diff >= 5)
}

// Mode cron : envoie les relances manuelles en file (wifi_outbox, contexte
// "relance") via les modèles de rappel. La date et le code sont lus dans le
// message déjà rédigé par l'app.
async function modeNotifRelance(req, res) {
  if (!YCLOUD_API_KEY) { res.status(500).json({ ok: false, error: "YCLOUD_APESPOT_API_KEY manquante." }); return; }
  const now = new Date();
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const r = await fetch(
    `${SUPABASE_URL}/rest/v1/wifi_outbox?statut=eq.en_attente&contexte=eq.relance&select=id,telephone,nom,message&order=created_at.asc&limit=20`,
    { headers: sbHeaders() }
  );
  if (!r.ok) { const t = await r.text().catch(() => ""); res.status(500).json({ ok: false, error: `lecture ${r.status} ${t}` }); return; }
  const rows = (await r.json().catch(() => [])) || [];
  let envoyes = 0, ignores = 0, echecs = 0;
  for (const m of rows) {
    const tel = normalizePhone(m.telephone);
    const msg = m.message || "";
    // Fiche client = source fiable pour la date et le code (indépendant du
    // texte d'aperçu). Repli sur le message si la fiche n'est pas trouvée.
    let cli = null;
    if (m.nom) {
      const cr = await fetch(
        `${SUPABASE_URL}/rest/v1/wifi_clients?nom=eq.${encodeURIComponent(m.nom)}&select=date_exp,access_code&limit=1`,
        { headers: sbHeaders() }
      ).catch(() => null);
      if (cr && cr.ok) { const a = await cr.json().catch(() => []); cli = a && a[0]; }
    }
    const dateFr = (cli && cli.date_exp ? fmtDateFr(cli.date_exp) : null) || (msg.match(/\d{2}\/\d{2}\/\d{4}/) || [""])[0];
    const codeMsg = (msg.match(/CODE\s*:\s*([^\s\n]+)/i) || msg.match(/avec\s+\*?([A-Za-z0-9]{5,})\*?\s+dans/i) || [])[1];
    const code = (cli && cli.access_code) || codeMsg || "votre code";
    let diff = null;
    const dm = (dateFr || "").match(/(\d{2})\/(\d{2})\/(\d{4})/);
    if (dm) diff = Math.round((Date.UTC(+dm[3], +dm[2] - 1, +dm[1]) - today.getTime()) / 86400000);
    const modele = choisirRappelManuel(diff, m.nom, dateFr, code);
    if (!tel || !modele) { await marquerOutboxEnvoye(m.id); ignores++; continue; }
    try { await envoyerModele(tel, modele); await marquerOutboxEnvoye(m.id); envoyes++; }
    catch (e) { console.error("relance", m.id, e.message); echecs++; }
    await sleep(400);
  }
  res.status(200).json({ ok: true, mode: "notif-relance", total: rows.length, envoyes, ignores, echecs });
}

// Mode cron : envoie le message d'activation aux nouveaux clients (wifi_outbox,
// contexte "bienvenue") via le modèle activation_abonnements. L'offre, la date et
// le code d'accès sont lus en priorité dans la fiche client (wifi_clients), avec
// repli sur le message rédigé par l'app. Le code est le 4e paramètre ({{4}}).
async function modeNotifBienvenue(req, res) {
  if (!YCLOUD_API_KEY) { res.status(500).json({ ok: false, error: "YCLOUD_APESPOT_API_KEY manquante." }); return; }
  const r = await fetch(
    `${SUPABASE_URL}/rest/v1/wifi_outbox?statut=eq.en_attente&contexte=eq.bienvenue&select=id,telephone,nom,message&order=created_at.asc&limit=20`,
    { headers: sbHeaders() }
  );
  if (!r.ok) { const t = await r.text().catch(() => ""); res.status(500).json({ ok: false, error: `lecture ${r.status} ${t}` }); return; }
  const rows = (await r.json().catch(() => [])) || [];
  let envoyes = 0, ignores = 0, echecs = 0;
  for (const m of rows) {
    const tel = normalizePhone(m.telephone);
    const msg = m.message || "";
    // Fiche client (source fiable pour l'offre, la date et le code d'accès).
    let cli = null;
    if (m.nom) {
      const cr = await fetch(
        `${SUPABASE_URL}/rest/v1/wifi_clients?nom=eq.${encodeURIComponent(m.nom)}&select=offre,date_exp,access_code&limit=1`,
        { headers: sbHeaders() }
      ).catch(() => null);
      if (cr && cr.ok) { const a = await cr.json().catch(() => []); cli = a && a[0]; }
    }
    const offreMsg = (msg.match(/(?:offre|debit)\s*:\s*([^\n*]+)/i) || [])[1];
    const offre = ((cli && cli.offre) || (offreMsg && offreMsg.trim()) || "—");
    const dateFr = (cli && cli.date_exp ? fmtDateFr(cli.date_exp) : null) || (msg.match(/\d{2}\/\d{2}\/\d{4}/) || ["—"])[0];
    const codeMsg = (msg.match(/code\s*:\s*\*?([A-Za-z0-9]+)/i) || msg.match(/avec\s+\*?([A-Za-z0-9]{5,})\*?\s+dans/i) || [])[1];
    const code = ((cli && cli.access_code) || codeMsg || "—");
    if (!tel) { await marquerOutboxEnvoye(m.id); ignores++; continue; }
    try {
      await envoyerModele(tel, { name: MODELE_ACTIVATION, params: [m.nom || "client", offre, dateFr, code] });
      await marquerOutboxEnvoye(m.id);
      envoyes++;
    } catch (e) { console.error("bienvenue", m.id, e.message); echecs++; }
    await sleep(400);
  }
  res.status(200).json({ ok: true, mode: "notif-bienvenue", total: rows.length, envoyes, ignores, echecs });
}

// Mode cron : alerte l'admin principal des dépenses à valider (modèle
// alerte_depense). Lit les événements auprès de /api/depenses-validation
// (modele + params + adminTel), envoie, puis marque les traités.
async function modeNotifDepenses(req, res) {
  if (!YCLOUD_API_KEY) { res.status(500).json({ ok: false, error: "YCLOUD_APESPOT_API_KEY manquante." }); return; }
  let events = [], adminTel = "";
  try {
    const gr = await fetch(`${APP_URL}/api/depenses-validation?cle=${encodeURIComponent(CLE_ROBOT || "")}`);
    const gd = await gr.json().catch(() => ({}));
    events = (gd && gd.events) || [];
    adminTel = normalizePhone(gd && gd.adminTel);
  } catch (e) { res.status(500).json({ ok: false, error: "lecture depenses " + e.message }); return; }

  const marks = [];
  let envoyes = 0, echecs = 0;
  for (const ev of events) {
    if (!ev || !ev.modele || !Array.isArray(ev.params)) { if (ev) marks.push({ table: ev.table, id: ev.id }); continue; }
    if (!adminTel) { marks.push({ table: ev.table, id: ev.id }); continue; } // pas d'admin principal avec numéro
    try { await envoyerModele(adminTel, { name: ev.modele, params: ev.params }); envoyes++; marks.push({ table: ev.table, id: ev.id }); }
    catch (e) { console.error("depense", ev.table, e.message); echecs++; } // échec : pas de mark → nouvelle tentative
    await sleep(300);
  }
  if (marks.length) {
    await fetch(`${APP_URL}/api/depenses-validation?cle=${encodeURIComponent(CLE_ROBOT || "")}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "marquer", ids: marks }),
    }).catch(() => {});
  }
  res.status(200).json({ ok: true, mode: "notif-depenses", events: events.length, envoyes, echecs, marques: marks.length });
}

// Appels internes aux endpoints existants (mêmes contrats que pour le robot).
async function appReactiverGET(q, adminTel) {
  const url = `${APP_URL}/api/reactiver?cle=${encodeURIComponent(CLE_ROBOT || "")}&q=${encodeURIComponent(q)}&admin_tel=${encodeURIComponent(adminTel)}`;
  const res = await fetch(url);
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
async function appReactiverPOST(id, montant, mode, adminTel, force) {
  const corps = { id, montant, admin_tel: adminTel };
  if (mode) corps.mode = mode;
  if (force) corps.force = true;
  const res = await fetch(`${APP_URL}/api/reactiver?cle=${encodeURIComponent(CLE_ROBOT || "")}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(corps),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
async function appDepensesDecider(code, decision, motif, adminTel) {
  const res = await fetch(`${APP_URL}/api/depenses-validation?cle=${encodeURIComponent(CLE_ROBOT || "")}`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "decider", code, decision, motif, admin_tel: adminTel }),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

// --- État en base (serveur sans mémoire) ---
async function setPending(adminTel, data) {
  const expire = new Date(Date.now() + PENDING_TTL_MIN * 60000).toISOString();
  await fetch(`${SUPABASE_URL}/rest/v1/wifi_wa_pending?on_conflict=admin_tel`, {
    method: "POST",
    headers: sbHeaders({ Prefer: "resolution=merge-duplicates,return=minimal" }),
    body: JSON.stringify({ admin_tel: adminTel, data, expire_at: expire }),
  }).catch(() => {});
}
async function getPending(adminTel) {
  const nowIso = new Date().toISOString();
  const r = await fetch(
    `${SUPABASE_URL}/rest/v1/wifi_wa_pending?admin_tel=eq.${encodeURIComponent(adminTel)}&expire_at=gt.${encodeURIComponent(nowIso)}&select=data`,
    { headers: sbHeaders() }
  ).catch(() => null);
  if (!r || !r.ok) return null;
  const rows = await r.json().catch(() => []);
  return rows && rows[0] ? rows[0].data : null;
}
async function delPending(adminTel) {
  await fetch(`${SUPABASE_URL}/rest/v1/wifi_wa_pending?admin_tel=eq.${encodeURIComponent(adminTel)}`, {
    method: "DELETE", headers: sbHeaders({ Prefer: "return=minimal" }),
  }).catch(() => {});
}
// Anti-doublon : true si le message a déjà été traité (YCloud peut ré-émettre).
async function dejaVu(mid) {
  if (!mid) return false;
  const r = await fetch(`${SUPABASE_URL}/rest/v1/wifi_wa_seen?mid=eq.${encodeURIComponent(mid)}&select=mid`, { headers: sbHeaders() }).catch(() => null);
  if (r && r.ok) {
    const rows = await r.json().catch(() => []);
    if (rows && rows.length) return true;
  }
  await fetch(`${SUPABASE_URL}/rest/v1/wifi_wa_seen`, {
    method: "POST", headers: sbHeaders({ Prefer: "return=minimal" }), body: JSON.stringify({ mid }),
  }).catch(() => {});
  return false;
}

// Extrait le message utile du payload YCloud, quel que soit l'emboîtement.
function extraireMessage(body) {
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { return null; } }
  if (!body || typeof body !== "object") return null;
  const m = body.whatsappInboundMessage || (body.data && body.data.whatsappInboundMessage) || null;
  if (!m || typeof m !== "object") return null;
  const from = String(m.from || "").replace(/[^\d]/g, "");
  const to = String(m.to || "").replace(/[^\d]/g, "");
  const mid = m.id || m.wamid || m.messageId || "";
  const texte =
    (m.text && m.text.body) ||
    (m.button && (m.button.text || m.button.payload)) ||
    (m.interactive && m.interactive.button_reply && m.interactive.button_reply.title) ||
    "";
  return { from, to, mid: String(mid), texte: String(texte || "").trim() };
}

// Dispatch d'une commande admin (reprend la logique de traiterMessage du robot).
async function traiterCommande(adminTel, texte) {
  const haut = texte.toUpperCase();
  if (!haut) return;

  // 1) REACTIVER <nom|code> <montant> [mode]
  if (haut.startsWith("REACTIVER") || haut.startsWith("RÉACTIVER")) {
    const reste = texte.replace(/^r[ée]activer/i, "").trim();
    const tokens = reste.split(/\s+/).filter(Boolean);
    const idxMontant = tokens.findIndex((t) => /^\d+$/.test(t.replace(/[.\s]/g, "")));
    const montant = idxMontant >= 0 ? parseInt(tokens[idxMontant].replace(/[.\s]/g, ""), 10) : NaN;
    const q = (idxMontant >= 0 ? tokens.slice(0, idxMontant) : tokens).join(" ").trim();
    const mode = idxMontant >= 0 ? tokens.slice(idxMontant + 1).join(" ").trim() : "";
    if (!q || isNaN(montant) || montant <= 0) {
      await envoyerTexte(adminTel, "Format : REACTIVER <nom ou code> <montant> [mode]\nEx : REACTIVER BODJONA 2000\nEx : REACTIVER BODJONA 2000 espèces");
      return;
    }
    const { status, data } = await appReactiverGET(q, adminTel);
    if (status === 403) return; // pas un admin : silence
    if (!data.ok) { await envoyerTexte(adminTel, "Erreur lors de la recherche. Réessaie."); return; }
    const matches = data.matches || [];
    if (matches.length === 0) { await envoyerTexte(adminTel, `Aucun client trouvé pour « ${q} ».`); return; }
    if (matches.length > 1) {
      const liste = matches.slice(0, 8).map((m) => `• ${m.nom} (code ${m.accessCode}) — expire le ${m.dateExpFr}`).join("\n");
      await envoyerTexte(adminTel, `Plusieurs clients correspondent :\n${liste}\n\nRenvoie avec le CODE, ex : REACTIVER ${matches[0].accessCode} ${montant}`);
      return;
    }
    const m = matches[0];
    const modeAffiche = mode || "Mix by Yas";
    const garde = m.garde || {};
    if (garde.bloque) {
      await envoyerTexte(adminTel, `⏳ *${m.nom}* vient d'être réabonné.\nRéessaie dans ${garde.minutesLeft} min (ou via l'app par l'administrateur principal).`);
      return;
    }
    const avert = m.aNumero ? "" : "\n⚠️ Ce client n'a pas de numéro.";
    let avertDouble = "";
    if (garde.avertir) {
      const qui = garde.qui ? ` par ${garde.qui}` : "";
      const quand = garde.quandFr ? ` le ${garde.quandFr}` : "";
      avertDouble = `\n⚠️ Déjà réabonné${qui}${quand}. Confirme seulement si c'est bien un nouveau paiement.`;
    }
    await setPending(adminTel, { id: m.id, nom: m.nom, montant, mode, newExpirationFr: m.newExpirationFr, force: !!garde.avertir });
    await envoyerTexte(adminTel,
      `Trouvé : *${m.nom}* (code ${m.accessCode})\n` +
      `Expire le ${m.dateExpFr} → nouvelle échéance le *${m.newExpirationFr}*\n` +
      `Paiement : *${montant} F* (${modeAffiche})${avert}${avertDouble}\n\n` +
      `Réponds *OUI* pour confirmer, ou *NON* pour annuler.`);
    return;
  }

  // 1bis) VALIDER / REJETER <code> [motif] (réservé à l'admin principal côté serveur)
  if (haut.startsWith("VALIDER") || haut.startsWith("REJETER")) {
    const estRejet = haut.startsWith("REJETER");
    const reste = texte.replace(/^(valider|rejeter)/i, "").trim();
    const toks = reste.split(/\s+/).filter(Boolean);
    const code = (toks[0] || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    const motif = toks.slice(1).join(" ").trim();
    if (!code) { await envoyerTexte(adminTel, "Format : VALIDER <code>  ou  REJETER <code> motif"); return; }
    if (estRejet && !motif) { await envoyerTexte(adminTel, `Motif obligatoire pour rejeter.\nEx : REJETER ${code} trop cher`); return; }
    const { status, data } = await appDepensesDecider(code, estRejet ? "rejeter" : "valider", motif, adminTel);
    if (status === 403) { await envoyerTexte(adminTel, "Validation réservée à l'administrateur principal."); return; }
    if (!data.ok) {
      if (data.error === "introuvable") await envoyerTexte(adminTel, `Aucune dépense en attente avec le code ${code}.`);
      else if (data.error === "motif_requis") await envoyerTexte(adminTel, "Motif obligatoire pour rejeter.");
      else await envoyerTexte(adminTel, "Erreur lors de la décision. Réessaie.");
      return;
    }
    // Notifie l'initiateur de la dépense via le modèle officiel (best-effort).
    let suffixe = "";
    const ini = data.initiator;
    if (ini && ini.telephone) {
      try {
        const telIni = normalizePhone(ini.telephone);
        if (ini.decision === "rejeter") {
          await envoyerModele(telIni, { name: MODELE_DEPENSE_REJET, params: [ini.montant || "", ini.type || "", ini.motif || "—"] });
        } else {
          await envoyerModele(telIni, { name: MODELE_DEPENSE_OK, params: [ini.montant || "", ini.type || ""] });
        }
        suffixe = "\nL'initiateur a été notifié.";
      } catch (e) { console.error("notif initiateur", e.message); suffixe = "\n(Initiateur non notifié — modèle non approuvé ?)"; }
    }
    await envoyerTexte(adminTel, (data.adminConfirm || "Fait.") + suffixe);
    return;
  }

  // 2) OUI / NON — seulement s'il y a une confirmation en attente.
  const pend = await getPending(adminTel);
  if (pend) {
    if (haut === "OUI") {
      await delPending(adminTel);
      const { status, data } = await appReactiverPOST(pend.id, pend.montant, pend.mode, adminTel, pend.force);
      if (status === 403) { await envoyerTexte(adminTel, "Action refusée : tu n'es pas autorisé."); return; }
      if (status === 409 && data && data.error === "bloque_1h") {
        await envoyerTexte(adminTel, `⏳ *${pend.nom}* vient d'être réabonné. Réessaie dans ${data.minutesLeft} min.`);
        return;
      }
      if (status === 409 && data && data.error === "confirmation_requise") {
        const qui = data.qui ? ` par ${data.qui}` : "";
        const quand = data.quandFr ? ` le ${data.quandFr}` : "";
        await setPending(adminTel, { ...pend, force: true });
        await envoyerTexte(adminTel, `⚠️ *${pend.nom}* a déjà été réabonné${qui}${quand}.\nRéponds *OUI* pour confirmer quand même, ou *NON* pour annuler.`);
        return;
      }
      if (!data.ok) { await envoyerTexte(adminTel, "Échec de la réactivation. Réessaie ou vérifie dans l'app."); return; }
      // Envoi du reçu PDF au client (best-effort : la réactivation est déjà
      // faite ; en cas d'échec on en informe l'admin sans tout bloquer).
      const aClient = data.client && data.client.telephone;
      let ligneClient;
      if (aClient && data.recuPdf) {
        try {
          await envoyerRecuClient(data.client.telephone, data.client.nom, data.client.newExpirationFr, data.recuPdf, data.recuNom);
          ligneClient = "✅ Reçu PDF envoyé au client.";
        } catch (e) {
          console.error("recu client", e.message);
          ligneClient = "⚠️ Reçu NON envoyé au client (modèle non encore approuvé ? réessaie depuis l'app).";
        }
      } else if (aClient) {
        ligneClient = "Reçu indisponible (PDF non généré).";
      } else {
        ligneClient = "Client sans numéro WhatsApp.";
      }
      // Annonce aux autres admins (modèle annonce_reabo_admin).
      let nbAdmins = 0;
      try {
        const dests = (data.broadcast && data.broadcast.destinataires) || [];
        const auteur = (data.broadcast && data.broadcast.auteur) || "Un administrateur";
        nbAdmins = await envoyerAnnonceAdmins(dests, auteur, data.client.nom, data.client.newExpirationFr, pend.montant, data.mode);
      } catch (e) { console.error("annonce admins", e.message); }
      await envoyerTexte(adminTel,
        `✅ *${data.client.nom}* réactivé jusqu'au *${data.client.newExpirationFr}*.\n` +
        `Paiement de ${pend.montant} F (${data.mode || "Mix by Yas"}) enregistré dans la caisse.\n` +
        ligneClient +
        (nbAdmins > 0 ? `\n📣 ${nbAdmins} autre(s) admin(s) informé(s).` : ""));
      return;
    }
    if (haut === "NON" || haut === "ANNULER") {
      await delPending(adminTel);
      await envoyerTexte(adminTel, "Réactivation annulée.");
      return;
    }
  }
  // Tout autre message : rien (support humain).
}

// Point d'entrée du webhook : filtre le numéro, déduplique, dispatche.
async function traiterWebhook(req) {
  const body = (typeof req.body === "string") ? (() => { try { return JSON.parse(req.body); } catch { return {}; } })() : (req.body || {});
  const evType = body && body.type ? String(body.type) : "";
  if (evType && !/inbound/i.test(evType)) return; // on ignore les accusés de réception, statuts, etc.
  const msg = extraireMessage(body);
  if (!msg || !msg.from) return;
  if (msg.to && msg.to !== NUMERO_APESPOT) return; // message destiné à un autre numéro (BMI) : ignoré
  if (!msg.texte) return;
  if (await dejaVu(msg.mid)) return;
  await traiterCommande(msg.from, msg.texte);
}

export default async (req, res) => {
  const err = envError();
  if (err) { res.status(500).json({ ok: false, error: err }); return; }

  // Autorisation fail-closed : il faut la clé du robot (ou, à défaut, celle du
  // cron existant). Sans clé configurée côté serveur, on refuse tout.
  const cle = (req.query && req.query.cle) || "";
  const estWebhook = req.query && (req.query.webhook === "1" || req.query.webhook === "true");
  const autorise =
    (CLE_ROBOT && cle === CLE_ROBOT) ||
    (CLE_CRON && cle === CLE_CRON) ||
    (estWebhook && CLE_WEBHOOK && cle === CLE_WEBHOOK);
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

  // Webhook commandes entrantes (YCloud) : ?webhook=1
  // On répond TOUJOURS 200 (même en cas d'erreur interne) pour éviter que YCloud
  // ne ré-essaie en boucle puis ne désactive le webhook.
  if (req.query && (req.query.webhook === "1" || req.query.webhook === "true")) {
    try { await traiterWebhook(req); } catch (e) { console.error("webhook", e && e.message); }
    res.status(200).json({ ok: true });
    return;
  }

  // Mode notification des bonus (cron) : ?notif=bonus
  if (req.query && req.query.notif === "bonus") {
    await modeNotifBonus(req, res);
    return;
  }

  // Mode envoi des reçus en file (cron) : ?notif=recu
  if (req.query && req.query.notif === "recu") {
    await modeNotifRecu(req, res);
    return;
  }

  // Mode alertes internes à l'équipe (cron) : ?notif=alertes
  if (req.query && req.query.notif === "alertes") {
    await modeNotifAlertes(req, res);
    return;
  }

  // Mode relances manuelles en file (cron) : ?notif=relance
  if (req.query && req.query.notif === "relance") {
    await modeNotifRelance(req, res);
    return;
  }

  // Mode activation nouveau client (cron) : ?notif=bienvenue
  if (req.query && req.query.notif === "bienvenue") {
    await modeNotifBienvenue(req, res);
    return;
  }

  // Mode alertes dépenses à valider (cron) : ?notif=depenses
  if (req.query && req.query.notif === "depenses") {
    await modeNotifDepenses(req, res);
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
