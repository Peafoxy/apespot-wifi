import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";

/**
 * Alerte Client WiFi — APESPOT WI-FI
 * Tableau de bord des abonnements WiFi (statut / jours restants) + suivi des paiements clients.
 *
 * Persistance : Supabase, mais le navigateur ne parle plus jamais directement
 * à la base. Toutes les requêtes passent par les fonctions serveur Vercel
 * (/api/login, /api/db, /api/storage) qui détiennent seules la clé
 * service_role. Le RLS est activé sur toutes les tables wifi_* (voir
 * supabase/security-rls.sql) : la clé publique anon n'a plus aucun accès.
 *
 * La connexion (PIN admin/technicien, code client) est vérifiée côté serveur
 * par /api/login, qui délivre un jeton de session signé stocké localement.
 *
 * MODE DÉMO AUTOMATIQUE : en local (vite sur localhost, sans fonctions
 * serveur), l'app fonctionne toute seule avec des données de démonstration
 * sauvegardées dans le navigateur (localStorage). Une fois déployée sur
 * Vercel, elle bascule automatiquement sur le mode connecté.
 */

const VAPID_PUBLIC_KEY = "BJR_OCj3YzQehhFRzZimm42AE9nvkTYb0JctOl7GM581isdDykE_qztnbtTOjKydXXB6COmzDkF12TMFLBf8_ew";
// Accès localStorage tolérant : certains navigateurs (Safari en navigation
// privée, cookies bloqués) lèvent une exception au moindre accès. Sans garde,
// un simple getItem au chargement du module faisait planter TOUTE l'app (page
// blanche, avant même qu'un écran d'erreur puisse s'afficher). On renvoie null
// en cas d'échec.
function lireStockageLocal(cle) {
  try {
    return typeof window !== "undefined" ? window.localStorage.getItem(cle) : null;
  } catch {
    return null;
  }
}

// Écriture localStorage tolérante (même raison que lireStockageLocal : ne
// jamais laisser un stockage bloqué faire planter l'app).
function ecrireStockageLocal(cle, valeur) {
  try {
    if (typeof window !== "undefined") window.localStorage.setItem(cle, valeur);
  } catch { /* stockage indisponible : on ignore */ }
}

// Mode démo sur localhost (vite seul, pas de /api). Pour tester les fonctions
// serveur en local avec `vercel dev` : localStorage.setItem("apespot-force-backend", "1")
const IS_LOCAL_DEV =
  typeof window !== "undefined" &&
  /^(localhost|127\.|0\.0\.0\.0)/.test(window.location.hostname) &&
  lireStockageLocal("apespot-force-backend") !== "1";
const SUPABASE_CONFIGURED = !IS_LOCAL_DEV;

const LOCAL_CLIENTS_KEY = "bmi-wifi-clients-demo";
const LOCAL_PAYMENTS_KEY = "bmi-wifi-payments-demo";
const LOCAL_VERSEMENTS_KEY = "bmi-wifi-versements-demo";
const LOCAL_MESSAGES_KEY = "bmi-wifi-messages-demo";
const LOCAL_COMPLAINTS_KEY = "bmi-wifi-complaints-demo";
const LOCAL_USERS_KEY = "bmi-wifi-users-demo";
const LOCAL_PAYMENT_REQUESTS_KEY = "bmi-wifi-payment-requests-demo";
const LOCAL_TICKET_REQUESTS_KEY = "bmi-wifi-ticket-requests-demo";
const LOCAL_TICKET_DURATIONS_KEY = "bmi-wifi-ticket-durations-demo";
const LOCAL_OFFICE_LOCATION_KEY = "bmi-wifi-office-location-demo";
const LOCAL_FUEL_RATE_KEY = "bmi-wifi-fuel-rate-demo";
const LOCAL_FUEL_EXPENSES_KEY = "bmi-wifi-fuel-expenses-demo";
const LOCAL_EXPENSE_LINES_KEY = "bmi-wifi-expense-lines-demo";
const LOCAL_PERDIEM_KEY = "bmi-wifi-perdiem-demo";
const LOCAL_OTHER_EXPENSES_KEY = "bmi-wifi-other-expenses-demo";

function uid() {
  return "d_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

// Codes d'accès internes — utilisés uniquement pour créer le tout premier compte Admin/Technicien.
// Une fois connecté, gère les comptes depuis l'onglet "Utilisateurs".
const DEFAULT_ADMIN_PIN = "2580";
const SESSION_KEY = "apespot-wifi-session";
const IS_MOBILE_DEVICE = typeof navigator !== "undefined" && /Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
const INACTIVITY_LIMIT_MS = (IS_MOBILE_DEVICE ? 3 : 15) * 60 * 1000; // 3 min sur téléphone, 15 min sur ordinateur
const INACTIVITY_WARNING_MS = 15 * 1000; // avertissement 15s avant la déconnexion
const UNDO_PAYMENT_WINDOW_MS = 72 * 60 * 60 * 1000; // 72h pour annuler un paiement/réabonnement
const DEFAULT_TECH_PIN = "1470";

// Code client déterministe : 4 derniers chiffres du téléphone + 2 premières lettres du nom.
function computeClientCode(nom, telephone) {
  const digits = (telephone || "").replace(/[^\d]/g, "");
  const last4 = digits ? digits.slice(-4).padStart(4, "0") : "0000";
  const letters = (nom || "").trim().toUpperCase().replace(/[^A-ZÀ-Ý]/g, "");
  const first2 = (letters.slice(0, 2) || "XX").padEnd(2, "X");
  return last4 + first2;
}

// Profils de vitesse (doivent correspondre EXACTEMENT aux profils du MikroTik).
const PROFILS_VITESSE = ["2Mbps", "5Mbps", "20Mbps", "30Mbps", "50Mbps", "100Mbps", "200Mbps", "400Mbps", "1000Mbps"];
// Sépare une offre "30Mbps/10 000F" en { vitesse: "30Mbps", prix: "10 000F" }.
function splitOffre(offre) {
  const s = String(offre || "");
  const m = s.match(/(\d+)\s*Mbps/i);
  const vitesse = m ? `${m[1]}Mbps` : "";
  const slash = s.indexOf("/");
  const prix = slash >= 0 ? s.slice(slash + 1).trim() : (vitesse ? "" : s.trim());
  return { vitesse, prix };
}
// Recompose l'offre à partir de la vitesse (liste) et du prix (texte libre).
function joinOffre(vitesse, prix) {
  const v = (vitesse || "").trim();
  const p = (prix || "").trim();
  if (v && p) return `${v}/${p}`;
  return v || p || "";
}

function generateUserPin() {
  // 6 chiffres : un espace 1 000 000 fois plus large qu'à 4 chiffres, ce qui
  // rend le forçage inutile (combiné à la limite de tentatives côté serveur).
  return String(Math.floor(100000 + Math.random() * 900000));
}

const LOGO_DATA_URI = "/logo.png"; // image externalisée (public/logo.png) pour alléger le démarrage

// ---- Session côté navigateur : jeton signé délivré par /api/login ----
const TOKEN_KEY = "apespot-wifi-token";
let sessionToken = lireStockageLocal(TOKEN_KEY) || null;
// Horodatage de la dernière écriture utilisateur (hors présence) : sert au
// rafraîchissement automatique pour ne pas écraser une action juste faite avec
// une lecture serveur plus ancienne (voir la boucle de 90 s).
let horodatageDerniereEcriture = 0;

function setSessionToken(t) {
  sessionToken = t || null;
  try {
    if (t) localStorage.setItem(TOKEN_KEY, t);
    else localStorage.removeItem(TOKEN_KEY);
  } catch (e) { console.error(e); }
}

function authHeaders() {
  return sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {};
}

// Connexion via le serveur : le PIN/code n'est comparé que côté serveur, et la
// réponse contient le jeton de session + la fiche du compte connecté.
async function apiLogin(role, code) {
  const res = await fetch("/api/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ role, code }),
  });
  if (res.status === 401) return null; // code incorrect
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || !data.ok) throw new Error((data && data.error) || `Connexion impossible (${res.status}).`);
  setSessionToken(data.token);
  return data;
}

// Toutes les requêtes base passent par le proxy /api/db (clé service_role côté
// serveur uniquement) : même signature qu'avant pour ne rien changer ailleurs.
async function sbFetch(path, options = {}) {
  const res = await fetch("/api/db", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify({
      path,
      method: options.method || "GET",
      body: options.body ?? null,
      prefer: (options.headers && options.headers.Prefer) || undefined,
    }),
  });
  if (res.status === 401) {
    // Jeton expiré ou invalide : on nettoie la session ET on prévient l'app
    // (événement) pour qu'elle revienne VRAIMENT à l'écran de connexion. Sans
    // ça, l'app restait « connectée » en apparence mais toute lecture renvoyait
    // des données figées et toute écriture échouait en silence.
    setSessionToken(null);
    try { localStorage.removeItem(SESSION_KEY); } catch (e) { console.error(e); }
    if (typeof window !== "undefined") window.dispatchEvent(new Event("apespot-session-expiree"));
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Supabase ${options.method || "GET"} ${path} — ${res.status} ${text}`);
  }
  // Marque l'heure de la dernière écriture utilisateur (hors présence, qui bat
  // toutes les minutes) : le rafraîchissement automatique s'en sert pour ne pas
  // écraser une action juste faite avec une lecture serveur plus ancienne.
  const methode = (options.method || "GET").toUpperCase();
  if (methode !== "GET" && !path.startsWith("wifi_presence")) {
    horodatageDerniereEcriture = Date.now();
  }
  if (res.status === 204) return null;
  return res.json();
}

// ---- Supabase Storage (fichiers PDF des tickets) ----
const TICKETS_BUCKET = "tickets";
const RECEIPTS_BUCKET = "receipts";

async function sbStorageUpload(path, file, bucket = TICKETS_BUCKET) {
  const res = await fetch(`/api/storage?action=upload&bucket=${bucket}&path=${encodeURIComponent(path)}`, {
    method: "POST",
    headers: {
      "Content-Type": file.type || "application/pdf",
      ...authHeaders(),
    },
    body: file,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Upload échoué — ${res.status} ${text}`);
  }
  return res.json();
}

async function sbStorageDelete(path, bucket = TICKETS_BUCKET) {
  const res = await fetch("/api/storage?action=delete", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify({ bucket, path }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Suppression échouée — ${res.status} ${text}`);
  }
}

// ---- Rappel quotidien (notification push à 8h) ----
function urlBase64ToUint8Array(base64String) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i++) outputArray[i] = rawData.charCodeAt(i);
  return outputArray;
}

async function subscribeToDailyReminder(user) {
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
    return { ok: false, message: "Les notifications ne sont pas prises en charge sur cet appareil/navigateur." };
  }
  try {
    const registration = await navigator.serviceWorker.register("/sw.js");
    await navigator.serviceWorker.ready;
    const existingSub = await registration.pushManager.getSubscription();

    // Déjà activé sur cet appareil → un second clic désactive.
    if (existingSub) {
      const endpoint = existingSub.endpoint;
      await existingSub.unsubscribe();
      try {
        await sbFetch(`wifi_push_subscriptions?endpoint=eq.${encodeURIComponent(endpoint)}`, { method: "DELETE" });
      } catch (e) {
        console.error(e);
      }
      return { ok: true, active: false, message: "Rappel quotidien désactivé sur cet appareil." };
    }

    const permission = await Notification.requestPermission();
    if (permission !== "granted") {
      return { ok: false, message: "Autorisation refusée — active les notifications dans les réglages du navigateur pour ce site." };
    }
    const sub = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY),
    });
    const json = sub.toJSON();
    await sbFetch("wifi_push_subscriptions?on_conflict=endpoint", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates,return=representation" },
      body: JSON.stringify({
        endpoint: json.endpoint,
        p256dh: json.keys.p256dh,
        auth: json.keys.auth,
        role: user?.role || null,
        nom: user?.nom || null,
      }),
    });
    return { ok: true, active: true, message: "Rappel quotidien de 8h activé sur cet appareil." };
  } catch (e) {
    console.error(e);
    return { ok: false, message: "Erreur lors de l'activation des rappels." };
  }
}

// Les buckets sont privés : le serveur génère une URL signée temporaire.
async function sbStorageSignedUrl(path, bucket = TICKETS_BUCKET) {
  const res = await fetch("/api/storage?action=sign", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify({ bucket, path }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Lien de téléchargement impossible — ${res.status} ${text}`);
  }
  const data = await res.json();
  return data.url;
}

async function sbStorageClearBucket(bucket) {
  await fetch("/api/storage?action=clear", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify({ bucket }),
  });
}

const SEED_CLIENTS = [
  ["POROZI", "30 Mbps/10 000F", "2025-05-30"],
  ["CASH POWER", "CASH POWER", "2025-08-17"],
  ["MIPC TV1", "20 Mbps/10 000F", "2025-09-04"],
  ["DORIS", "20Mbps/8 000F", "2025-09-07"],
  ["BADAMELI", "30 Mbps/10 000F", "2025-09-25"],
  ["ADAM 55MIL", "22200060477355", "2025-10-07"],
  ["KETEVI", "20 Mbps/10 000F", "2025-12-02"],
  ["TGCOM ADAM 15 MIL", "22510423", "2026-01-30"],
  ["SEDDOR", "30 Mbps/15 000F", "2026-02-07"],
  ["ADJI", "20 Mbps/10 000F", "2026-02-10"],
  ["SEFORA", "31 Mbps/10 000F", "2026-02-11"],
  ["DOUTI", "29 Mbps/15 000F", "2026-02-15"],
  ["YACOUBOU", "31 Mbps/15 000F", "2026-02-25"],
  ["ALAIN", "30 Mbps/10 000F", "2026-03-03"],
  ["ISSIFOU", "5Mbps/8 000F", "2026-03-13"],
  ["DONNEE", "30 Mbps/10 000F", "2026-03-20"],
  ["KOUYOU", "30 Mbps/10 000F", "2026-03-26"],
  ["GABIN", "30 Mbps/10 000F", "2026-04-07"],
  ["AYEKPO", "30 Mbps/15 000F", "2026-04-11"],
  ["KPANDANG", "30 Mbps/10 000F", "2026-04-13"],
  ["CANALBOX BASE", "D779DFC0", "2026-05-18"],
  ["ADELLE", "20 Mbps/15 000F", "2026-04-24"],
  ["ANAHEA", "30 Mbps/15 000F", "2026-04-25"],
  ["AUSTIN", "30 Mbps/10 000F", "2026-04-26"],
  ["TCHALLA", "30 Mbps/15 000F", "2026-05-01"],
  ["OTOUDE", "30 Mbps/10 000F", "2026-05-01"],
  ["CONSTANCE", "30 Mbps/15 000F", "2026-05-03"],
  ["KOUWODO", "30 Mbps/10 000F", "2026-05-04"],
  ["NADEGE", "30 Mbps/15 000F", "2026-05-05"],
  ["GARBA", "20 Mbps/15 000F", "2026-05-07"],
  ["LAZARE", "5Mbps/8 000F", "2026-05-07"],
  ["AGO", "30 Mbps/15 000F", "2026-05-08"],
  ["YEVU", "20 Mbps/10 000F", "2026-05-08"],
  ["BOUKOU", "30 Mbps/10 000F", "2026-05-11"],
  ["TCHAYAO", "30 Mbps/15 000F", "2026-05-11"],
  ["AKARA", "30 Mbps/10 000F", "2026-05-11"],
  ["AMEWU", "20 Mbps/8 000F", "2026-05-11"],
  ["GOUDO", "30 Mbps/10 000F", "2026-05-12"],
  ["AGBLE", "30 Mbps/10 000F", "2026-05-12"],
  ["KPAMSSA", "30Mbps/10 000F", "2026-05-14"],
  ["GBAGUIDI", "30 Mbps/15 000F", "2026-05-15"],
  ["DELA", "20 Mbps/15 000F", "2026-05-15"],
  ["AKOMEDI", "30 Mbps/15 000F", "2026-05-15"],
  ["AWENA", "30 Mbps/10 000F", "2026-05-18"],
  ["BODJONA", "30 Mbps/10 000F", "2026-05-20"],
  ["MICHEL", "30 Mbps/15 000F", "2026-05-20"],
  ["BAKPA", "30 Mbps/10 000F", "2026-05-21"],
  ["FOULERA", "30 Mbps/10 000F", "2026-05-22"],
  ["FATI", "30 Mbps/15 000F", "2026-05-22"],
  ["PIERRE", "20 Mbps/10 000F", "2026-05-24"],
  ["JULIETTE", "30Mbps/10 000F", "2026-05-25"],
  ["TEBIE", "30 Mbps/15 000F", "2026-05-25"],
  ["LATEEF", "30 Mbps/10 000F", "2026-05-27"],
  ["SANDA", "30 Mbps/10 000F", "2026-05-27"],
  ["TEGNAMA", "30 Mbps/10 000F", "2026-05-28"],
  ["TGCOM BASE 30 MIL", "22534292", "2026-05-20"],
  ["TGCOM BASE 15 MIL", "22532910", "2026-05-28"],
  ["TGCOM BASE 2 15MIL", "22510092", "2026-05-29"],
  ["KITALA", "20 Mbps/15 000F", "2026-05-30"],
  ["TOGDJALA", "30 Mbps/15 000F", "2026-05-30"],
  ["MOUSTAFA 55MIL", "22200060481727", "2026-06-02"],
  ["DAGAN", "20 Mbps/10 000F", "2026-03-30"],
  ["AGBOGAH", "30 Mbps/10 000F", null],
  ["WOLOU", "30Mbps/10 000F", null],
  ["ESPOIR", "20 Mbps", null],
  ["HOME", "100 Mbps", null],
  ["ALVIN", "20 Mbps", null],
  ["BARTH", "20 Mbps", null],
  ["WIFIZONE", "20 Mbps", null],
  ["AVINATO", "20 Mbps", null],
  ["SYLVIE", "20 Mbps", null],
  ["SALEM", "20 Mbps", null],
].map(([nom, offre, dateExp]) => ({ nom, offre, telephone: null, dateExp }));

function todayMidnight() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

// Ajoute 1 mois à une date (YYYY-MM-DD) en respectant le calendrier : si le jour n'existe pas
// dans le mois suivant (ex: 31 janvier), on se cale sur le dernier jour de ce mois-là plutôt
// que de déborder sur le mois d'après.
// Ajoute un nombre de jours à une date (YYYY-MM-DD).
function addDaysToDate(dateStr, days) {
  const d = new Date(dateStr + "T00:00:00");
  d.setDate(d.getDate() + days);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// Ajoute N mois à une date, en respectant le calendrier (comme addOneMonthClamped, généralisé).
function addMonthsClamped(dateStr, months) {
  const d = new Date(dateStr + "T00:00:00");
  const day = d.getDate();
  const totalMonths = d.getFullYear() * 12 + d.getMonth() + months;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = ((totalMonths % 12) + 12) % 12;
  const lastDayOfTargetMonth = new Date(targetYear, targetMonth + 1, 0).getDate();
  const newDay = Math.min(day, lastDayOfTargetMonth);
  const newDate = new Date(targetYear, targetMonth, newDay);
  const pad = (n) => String(n).padStart(2, "0");
  return `${newDate.getFullYear()}-${pad(newDate.getMonth() + 1)}-${pad(newDate.getDate())}`;
}

// Calcule la nouvelle échéance après un bonus (jours/semaines/mois), à partir de l'échéance
// actuelle si elle n'est pas encore dépassée, sinon à partir d'aujourd'hui.
function computeBonusExpiration(currentDateExp, amount, unit) {
  const t = todayMidnight();
  const pad = (n) => String(n).padStart(2, "0");
  const todayStr = `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`;
  const base = !currentDateExp ? todayStr : (computeStatus(currentDateExp).statut === "EXPIRE" ? todayStr : currentDateExp);
  if (unit === "jour") return addDaysToDate(base, amount);
  if (unit === "semaine") return addDaysToDate(base, amount * 7);
  if (unit === "mois") return addMonthsClamped(base, amount);
  return base;
}

function addOneMonthClamped(dateStr) {
  const d = new Date(dateStr + "T00:00:00");
  const day = d.getDate();
  const totalMonths = d.getFullYear() * 12 + d.getMonth() + 1;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = totalMonths % 12;
  const lastDayOfTargetMonth = new Date(targetYear, targetMonth + 1, 0).getDate();
  const newDay = Math.min(day, lastDayOfTargetMonth);
  const newDate = new Date(targetYear, targetMonth, newDay);
  const pad = (n) => String(n).padStart(2, "0");
  return `${newDate.getFullYear()}-${pad(newDate.getMonth() + 1)}-${pad(newDate.getDate())}`;
}

const ARCHIVE_AFTER_MS = 7 * 24 * 60 * 60 * 1000; // 1 semaine
function isComplaintArchived(c) {
  return c.status === "resolu" && c.resolvedAt && Date.now() - new Date(c.resolvedAt).getTime() > ARCHIVE_AFTER_MS;
}
function matchesComplaintFilter(c, complaintFilter) {
  if (complaintFilter === "archived") return isComplaintArchived(c);
  if (isComplaintArchived(c)) return false; // les réclamations archivées sortent des autres catégories
  if (complaintFilter === "ALL") return true;
  return c.status === complaintFilter;
}

function computeStatus(dateExp) {
  if (!dateExp) return { jours: null, statut: "NA", action: "—" };
  const exp = new Date(dateExp + "T00:00:00");
  if (isNaN(exp.getTime())) return { jours: null, statut: "NA", action: "Date invalide" };
  const jours = Math.round((exp - todayMidnight()) / 86400000);
  if (jours < 0) return { jours, statut: "EXPIRE", action: "déjà coupé" };
  if (jours === 0) return { jours, statut: "ATTENTION", action: "À COUPER" };
  if (jours <= 2) return { jours, statut: "ATTENTION", action: "2ème notification" };
  if (jours < 5) return { jours, statut: "ATTENTION", action: "Notifier" };
  return { jours, statut: "OK", action: "ok" };
}

// Règle commune de renouvellement (clients ET lignes de dépenses) : si l'échéance n'est pas
// encore dépassée, on prolonge d'1 mois à partir d'elle. Si elle est déjà expirée, on repart
// d'1 mois à partir d'aujourd'hui (date du réabonnement), pas de l'ancienne échéance dépassée.
function computeRenewedExpiration(currentDateExp) {
  const todayStr = (() => {
    const t = todayMidnight();
    const pad = (n) => String(n).padStart(2, "0");
    return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`;
  })();
  if (!currentDateExp) return addOneMonthClamped(todayStr);
  const { statut } = computeStatus(currentDateExp);
  const base = statut === "EXPIRE" ? todayStr : currentDateExp;
  return addOneMonthClamped(base);
}

// Même règle, mais pour un paiement soumis via l'application : si l'abonnement était déjà
// expiré, on part de la date de SOUMISSION de la demande (pas du jour où l'admin la valide,
// qui peut être plus tardif).
function computeRenewedExpirationFromRequest(currentDateExp, requestCreatedAt) {
  const requestDateStr = requestCreatedAt ? requestCreatedAt.slice(0, 10) : null;
  if (!currentDateExp) return addOneMonthClamped(requestDateStr || computeRenewedExpiration(null));
  const { statut } = computeStatus(currentDateExp);
  if (statut !== "EXPIRE") return addOneMonthClamped(currentDateExp);
  const base = requestDateStr || (() => {
    const t = todayMidnight();
    const pad = (n) => String(n).padStart(2, "0");
    return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`;
  })();
  return addOneMonthClamped(base);
}

// Recule une date d'un jour (format YYYY-MM-DD).
function subtractOneDay(dateStr) {
  const d = new Date(dateStr + "T00:00:00");
  d.setDate(d.getDate() - 1);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// Règle spécifique aux Lignes (abonnements FAI) : l'échéance suivante est 1 mois moins 1 jour,
// pas 1 mois complet. Ne s'applique pas au réabonnement client, qui reste sur 1 mois plein.
function computeRenewedExpirationLigne(currentDateExp) {
  const { statut } = computeStatus(currentDateExp);
  // Ligne sans échéance ou déjà expirée : la nouvelle période démarre
  // aujourd'hui et se termine 1 mois plus tard moins 1 jour.
  if (!currentDateExp || statut === "EXPIRE") {
    return subtractOneDay(computeRenewedExpiration(currentDateExp));
  }
  // Ligne encore active : la période suivante démarre le LENDEMAIN de l'échéance
  // actuelle et court « 1 mois moins 1 jour » → fin = (échéance + 1 j) + 1 mois − 1 j.
  // On NE fait PAS addOneMonthClamped(échéance) directement : pour une échéance
  // en fin de mois court (le 30, ou février), cela « perd » un jour à chaque
  // renouvellement (ex. 30 sept. → 30 oct. au lieu du 31 oct.) et dérive.
  const debutPeriodeSuivante = addDaysToDate(currentDateExp, 1);
  return subtractOneDay(addOneMonthClamped(debutPeriodeSuivante));
}

function fmtDate(dateExp) {
  if (!dateExp) return "—";
  const d = new Date(dateExp + "T00:00:00");
  if (isNaN(d.getTime())) return "invalide";
  return d.toLocaleDateString("fr-FR", { day: "2-digit", month: "2-digit", year: "numeric" });
}

// Salutation selon l'heure : "Bonjour" le matin/journée, "Bonsoir" à partir de 18h.
function greeting() {
  const h = new Date().getHours();
  return h >= 18 || h < 5 ? "Bonsoir" : "Bonjour";
}

function fmtFCFA(n) {
  return (Number(n) || 0).toLocaleString("fr-FR") + " F";
}

// Distance à vol d'oiseau entre deux points GPS (km) — approximation, pas un itinéraire routier réel.
function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
const DEFAULT_FUEL_RATE_PER_KM = 200; // FCFA/km — valeur par défaut, modifiable par l'admin

// Génère un reçu PDF pour un paiement, retourné sous forme de Blob prêt à uploader.
// fmtFCFA utilise l'espace insécable fine du format fr-FR, absente de la police PDF de base
// (elle s'affichait comme "/"). On reformate ici avec un espace normal, PDF uniquement.
function fmtFCFAForPdf(n) {
  const num = Math.round(Number(n) || 0);
  return String(num).replace(/\B(?=(\d{3})+(?!\d))/g, " ") + " F";
}

// Détecte un vrai téléphone / tablette (pas un ordinateur). Sur PC, même quand
// le navigateur supporte le partage natif (Edge/Windows), on ne veut PAS ouvrir
// le menu « Partager » (qui ne propose que téléphone/WhatsApp) : un simple
// téléchargement est attendu, et l'utilisateur imprime ensuite depuis le PDF.
function estAppareilMobile() {
  if (typeof navigator === "undefined") return false;
  try {
    if (navigator.userAgentData && typeof navigator.userAgentData.mobile === "boolean") {
      return navigator.userAgentData.mobile;
    }
  } catch { /* userAgentData indisponible */ }
  return /Android|iPhone|iPad|iPod|Mobile|Windows Phone/i.test(navigator.userAgent || "");
}

// Remet un PDF entre les mains de l'utilisateur de la façon la PLUS visible
// selon l'appareil :
//  1. Sur téléphone : le menu de PARTAGE natif (« Enregistrer dans Fichiers »,
//     « Envoyer sur WhatsApp »...) — l'utilisateur choisit où va le fichier,
//     au lieu d'un téléchargement invisible qu'on ne retrouve pas.
//  2. Sur ordinateur : téléchargement classique dans le dossier Téléchargements
//     (on n'ouvre jamais le menu « Partager » de Windows).
// Renvoie "shared", "downloaded" ou "cancelled".
async function deliverPdf(blob, fileName, title) {
  const pdf = blob.type === "application/pdf" ? blob : new Blob([blob], { type: "application/pdf" });
  try {
    const file = new File([pdf], fileName, { type: "application/pdf" });
    if (estAppareilMobile() && typeof navigator !== "undefined" && navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: title || fileName });
        return "shared";
      } catch (e) {
        if (e && e.name === "AbortError") return "cancelled"; // l'utilisateur a fermé le menu
        // autre erreur : on retombe sur le téléchargement classique
      }
    }
  } catch { /* File non supporté : téléchargement classique */ }

  const blobUrl = URL.createObjectURL(pdf);
  const a = document.createElement("a");
  a.href = blobUrl;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(blobUrl), 10000);
  return "downloaded";
}

// Nom de fichier lisible pour le reçu : "Recu-NOM-DU-CLIENT-2026-08-20.pdf"
// au lieu d'un code technique. On retire les caractères interdits dans un nom
// de fichier tout en gardant les accents.
function receiptFileName(payment) {
  const nom = (payment.clientNom || "client")
    .replace(/[\\/:*?"<>|]+/g, " ")
    .trim()
    .replace(/\s+/g, "-") || "client";
  const d = payment.date ? `-${payment.date}` : "";
  return `Recu-${nom}${d}.pdf`;
}

async function buildReceiptDoc(payment) {
  // jsPDF chargé seulement au moment de générer un reçu (allège le
  // demarrage de l'app, surtout sur mobile).
  const { default: jsPDF } = await import("jspdf");
  const doc = new jsPDF({ unit: "mm", format: "a5" });
  const pageWidth = doc.internal.pageSize.getWidth();
  const marginX = 15;
  const tableWidth = pageWidth - marginX * 2;

  // ---- En-tête clair ----
  doc.setTextColor(20, 30, 42);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(18);
  doc.text("APESPOT WI-FI", pageWidth / 2, 18, { align: "center" });

  doc.setFont("helvetica", "normal");
  doc.setFontSize(10);
  doc.setTextColor(110, 120, 130);
  doc.text("Reçu de paiement", pageWidth / 2, 25, { align: "center" });

  doc.setDrawColor(62, 216, 195); // accent cyan de l'app
  doc.setLineWidth(0.8);
  doc.line(pageWidth / 2 - 16, 29, pageWidth / 2 + 16, 29);

  // ---- Tableau ----
  const rows = [
    ["Client", payment.clientNom || "—"],
    ["Montant", fmtFCFAForPdf(payment.montant)],
    ["Mode de paiement", payment.mode || "—"],
    ["Date", fmtDate(payment.date)],
  ];
  if (payment.newExpiration) rows.push(["Abonnement valable jusqu'au", fmtDate(payment.newExpiration)]);
  if (payment.note) {
    // Reçu CLIENT : on retire le « par <nom> » (info interne de traçabilité).
    // Ex. « Réactivation via WhatsApp par TIMO » -> « Réactivation via WhatsApp ».
    const refPublique = String(payment.note).replace(/\s+par\s+.+$/i, "").trim();
    if (refPublique) rows.push(["Référence", refPublique]);
  }
  rows.push(["N° de reçu", payment.id ? payment.id.slice(0, 8).toUpperCase() : "—"]);

  const rowH = 11;
  const colLabelW = tableWidth * 0.46;
  let y = 42;

  doc.setDrawColor(210, 216, 224);
  doc.setLineWidth(0.25);

  rows.forEach((row, i) => {
    const rowY = y + i * rowH;
    if (i % 2 === 0) {
      doc.setFillColor(244, 247, 250);
      doc.rect(marginX, rowY, tableWidth, rowH, "F");
    }
    doc.line(marginX, rowY, marginX + tableWidth, rowY);
    doc.line(marginX + colLabelW, rowY, marginX + colLabelW, rowY + rowH);

    doc.setFont("helvetica", "bold");
    doc.setFontSize(9.5);
    doc.setTextColor(40, 48, 58);
    doc.text(row[0], marginX + 4, rowY + rowH / 2 + 1.3, { maxWidth: colLabelW - 6 });

    doc.setFont("helvetica", "normal");
    doc.setTextColor(20, 20, 20);
    doc.text(String(row[1]), marginX + colLabelW + 4, rowY + rowH / 2 + 1.3, { maxWidth: tableWidth - colLabelW - 8 });
  });

  const tableBottom = y + rows.length * rowH;
  doc.line(marginX, tableBottom, marginX + tableWidth, tableBottom);
  doc.rect(marginX, y, tableWidth, rows.length * rowH);

  doc.setFontSize(8.5);
  doc.setTextColor(140, 148, 158);
  doc.setFont("helvetica", "italic");
  doc.text("Merci de votre confiance — APESPOT WI-FI", pageWidth / 2, tableBottom + 12, { align: "center" });

  return doc;
}

async function generateReceiptPDF(payment) {
  return (await buildReceiptDoc(payment)).output("blob");
}
// Reçu PDF en base64 (sans le préfixe « data:… ,») pour l'envoi via le robot
// (file d'attente outbox) : le reçu est joint au message WhatsApp du client,
// exactement comme pour une réactivation pilotée par WhatsApp.
async function generateReceiptBase64(payment) {
  const uri = (await buildReceiptDoc(payment)).output("datauristring");
  const i = uri.indexOf(",");
  return i >= 0 ? uri.slice(i + 1) : uri;
}

// Bilan comptable mensuel en PDF réel (jsPDF), au lieu de window.print() dont
// le rendu sur mobile chevauchait les tableaux. Multi-pages, en-têtes répétés.
async function generateBilanPDF(bilanData, monthLabel, totalClients) {
  const { default: jsPDF } = await import("jspdf");
  const doc = new jsPDF({ unit: "mm", format: "a4" });
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const marginX = 15;
  const contentW = pageW - marginX * 2;
  const bottomLimit = pageH - 18;
  let y = 0;

  const INK = [14, 21, 32], MUTE = [92, 108, 126], RED = [179, 38, 30];
  const LINE = [226, 230, 235], ZEBRA = [244, 246, 248], HEAD = [244, 246, 248];

  const newPage = () => { doc.addPage(); y = 18; };
  const ensure = (h) => { if (y + h > bottomLimit) newPage(); };

  // ---- En-tête (page 1) ----
  y = 18;
  doc.setTextColor(...INK); doc.setFont("helvetica", "bold"); doc.setFontSize(18);
  doc.text("APESPOT WI-FI", pageW / 2, y, { align: "center" });
  y += 6;
  doc.setFont("helvetica", "normal"); doc.setFontSize(11); doc.setTextColor(...MUTE);
  doc.text("Bilan comptable mensuel", pageW / 2, y, { align: "center" });
  y += 5;
  doc.setFontSize(9.5);
  const dateGen = new Date().toLocaleDateString("fr-FR", { day: "2-digit", month: "2-digit", year: "numeric" });
  doc.text(`Période : ${monthLabel}  ·  Généré le ${dateGen}`, pageW / 2, y, { align: "center" });
  y += 5;
  doc.setDrawColor(62, 216, 195); doc.setLineWidth(0.8);
  doc.line(pageW / 2 - 18, y, pageW / 2 + 18, y);
  y += 10;

  // ---- Cartes résumé (2 lignes de 2) ----
  const cards = [
    [fmtFCFAForPdf(bilanData.total), "Total encaissé"],
    [String(bilanData.count), "Paiements"],
    [fmtFCFAForPdf(bilanData.avg), "Montant moyen"],
    [String(totalClients), "Clients au total"],
  ];
  const cardW = (contentW - 8) / 2, cardH = 16;
  cards.forEach(([n, l], i) => {
    const cx = marginX + (i % 2) * (cardW + 8);
    const cy = y + Math.floor(i / 2) * (cardH + 6);
    doc.setDrawColor(...LINE); doc.setLineWidth(0.3);
    doc.roundedRect(cx, cy, cardW, cardH, 2, 2);
    doc.setFont("helvetica", "bold"); doc.setFontSize(14); doc.setTextColor(...INK);
    doc.text(n, cx + 5, cy + 8);
    doc.setFont("helvetica", "normal"); doc.setFontSize(8.5); doc.setTextColor(...MUTE);
    doc.text(l.toUpperCase(), cx + 5, cy + 13);
  });
  y += cardH * 2 + 6 + 8;

  // ---- Rendu d'une section titrée avec tableau paginé ----
  const sectionTitle = (title) => {
    ensure(14);
    doc.setFont("helvetica", "bold"); doc.setFontSize(10); doc.setTextColor(...MUTE);
    doc.text(title.toUpperCase(), marginX, y);
    y += 2;
    doc.setDrawColor(...LINE); doc.setLineWidth(0.3);
    doc.line(marginX, y, marginX + contentW, y);
    y += 5;
  };

  // cols: [{ w (0..1 of contentW), align, header }]
  const table = (cols, rows, { totalRow } = {}) => {
    const rowH = 8, headH = 8;
    const xs = []; let acc = marginX;
    cols.forEach((c) => { xs.push(acc); acc += c.w * contentW; });
    const drawHeader = () => {
      doc.setFillColor(...HEAD); doc.rect(marginX, y, contentW, headH, "F");
      doc.setFont("helvetica", "bold"); doc.setFontSize(8.5); doc.setTextColor(...MUTE);
      cols.forEach((c, i) => {
        const tx = c.align === "right" ? xs[i] + c.w * contentW - 3 : xs[i] + 3;
        doc.text(c.header.toUpperCase(), tx, y + 5.4, { align: c.align === "right" ? "right" : "left" });
      });
      doc.setDrawColor(...LINE); doc.setLineWidth(0.3);
      doc.line(marginX, y + headH, marginX + contentW, y + headH);
      y += headH;
    };
    ensure(headH + rowH);
    drawHeader();
    const drawRow = (cells, { bold, fill } = {}) => {
      if (y + rowH > bottomLimit) { newPage(); drawHeader(); }
      if (fill) { doc.setFillColor(...ZEBRA); doc.rect(marginX, y, contentW, rowH, "F"); }
      doc.setFont("helvetica", bold ? "bold" : "normal"); doc.setFontSize(8.5);
      cells.forEach((cell, i) => {
        doc.setTextColor(...(cell.color || INK));
        const c = cols[i];
        const tx = c.align === "right" ? xs[i] + c.w * contentW - 3 : xs[i] + 3;
        const maxW = c.w * contentW - 6;
        doc.text(String(cell.t), tx, y + 5.3, { align: c.align === "right" ? "right" : "left", maxWidth: maxW });
      });
      doc.setDrawColor(...LINE); doc.setLineWidth(0.2);
      doc.line(marginX, y + rowH, marginX + contentW, y + rowH);
      y += rowH;
    };
    rows.forEach((r, i) => drawRow(r, { fill: i % 2 === 0 }));
    if (totalRow) drawRow(totalRow, { bold: true, fill: true });
    y += 8;
  };

  // ---- Répartition par mode ----
  sectionTitle("Répartition par mode de paiement");
  const modeCols = [
    { w: 0.40, header: "Mode" },
    { w: 0.15, header: "Nb", align: "right" },
    { w: 0.27, header: "Montant", align: "right" },
    { w: 0.18, header: "Part", align: "right" },
  ];
  if (bilanData.byMode.length === 0) {
    table(modeCols, [[{ t: "Aucun paiement enregistré pour ce mois.", color: MUTE }, { t: "" }, { t: "" }, { t: "" }]]);
  } else {
    table(
      modeCols,
      bilanData.byMode.map((r) => [
        { t: r.mode }, { t: r.count, align: "right" },
        { t: fmtFCFAForPdf(r.sum) },
        { t: (bilanData.total ? Math.round((r.sum / bilanData.total) * 100) : 0) + "%" },
      ]),
      { totalRow: [{ t: "Total" }, { t: bilanData.count }, { t: fmtFCFAForPdf(bilanData.total) }, { t: "100%" }] }
    );
  }

  // ---- Charges & bénéfice net ----
  sectionTitle("Charges & bénéfice net");
  const chargeCols = [{ w: 0.70, header: "Poste" }, { w: 0.30, header: "Montant", align: "right" }];
  table(chargeCols, [
    [{ t: "Total encaissé (abonnements)" }, { t: fmtFCFAForPdf(bilanData.total) }],
    [{ t: `Carburant technicien (${bilanData.fuelCount} déplacement${bilanData.fuelCount > 1 ? "s" : ""})` }, { t: "- " + fmtFCFAForPdf(bilanData.fuelTotal), color: RED }],
    [{ t: `Lignes (${bilanData.lignesCount} ligne${bilanData.lignesCount > 1 ? "s" : ""} active${bilanData.lignesCount > 1 ? "s" : ""})` }, { t: "- " + fmtFCFAForPdf(bilanData.lignesMonthTotal), color: RED }],
    [{ t: `Perdiem (${bilanData.perdiemCount} versement${bilanData.perdiemCount > 1 ? "s" : ""})` }, { t: "- " + fmtFCFAForPdf(bilanData.perdiemMonthTotal), color: RED }],
    [{ t: `Autres dépenses (${bilanData.autresCount})` }, { t: "- " + fmtFCFAForPdf(bilanData.autresMonthTotal), color: RED }],
  ], { totalRow: [{ t: "Bénéfice net du mois" }, { t: fmtFCFAForPdf(bilanData.netBenefit) }] });

  // ---- Détail des paiements ----
  sectionTitle("Détail des paiements du mois");
  const payCols = [
    { w: 0.16, header: "Date" },
    { w: 0.30, header: "Client" },
    { w: 0.20, header: "Mode" },
    { w: 0.18, header: "Montant", align: "right" },
    { w: 0.16, header: "Note" },
  ];
  if (bilanData.sorted.length === 0) {
    table(payCols, [[{ t: "Aucun paiement enregistré pour ce mois.", color: MUTE }, { t: "" }, { t: "" }, { t: "" }, { t: "" }]]);
  } else {
    table(payCols, bilanData.sorted.map((p) => [
      { t: fmtDate(p.date) }, { t: p.clientNom || "-" }, { t: p.mode || "-" },
      { t: fmtFCFAForPdf(p.montant), align: "right" }, { t: p.note || "-" },
    ]));
  }

  // ---- État du parc ----
  sectionTitle("État du parc clients WiFi (à la date de génération)");
  const parcCols = [{ w: 0.70, header: "Statut" }, { w: 0.30, header: "Nombre", align: "right" }];
  table(parcCols, [
    [{ t: "Expirés" }, { t: bilanData.nbExpire }],
    [{ t: "À surveiller" }, { t: bilanData.nbAttention }],
    [{ t: "À jour" }, { t: bilanData.nbOk }],
  ], { totalRow: [{ t: "Total clients" }, { t: totalClients }] });

  // ---- Pied de page sur chaque page ----
  const pages = doc.internal.getNumberOfPages();
  for (let i = 1; i <= pages; i++) {
    doc.setPage(i);
    doc.setFont("helvetica", "italic"); doc.setFontSize(8); doc.setTextColor(...MUTE);
    doc.text("APESPOT WI-FI · Document généré automatiquement", pageW / 2, pageH - 10, { align: "center" });
    doc.text(`Page ${i} / ${pages}`, pageW - marginX, pageH - 10, { align: "right" });
  }

  return doc.output("blob");
}

// Bilan COMPLET en PDF (reprend tout l'onglet Bilan). Multi-pages.
async function generateBilanCompletPDF(bc) {
  const { default: jsPDF } = await import("jspdf");
  const doc = new jsPDF({ unit: "mm", format: "a4" });
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const marginX = 15;
  const contentW = pageW - marginX * 2;
  const bottomLimit = pageH - 18;
  let y = 0;

  const INK = [14, 21, 32], MUTE = [92, 108, 126], RED = [179, 38, 30], GREEN = [22, 120, 70];
  const LINE = [226, 230, 235], ZEBRA = [244, 246, 248], HEAD = [244, 246, 248];
  const newPage = () => { doc.addPage(); y = 18; };
  const ensure = (h) => { if (y + h > bottomLimit) newPage(); };
  // Filet de sécurité : retire emojis / flèches / caractères non gérés par la
  // police du PDF (ils s'affichent sinon en charabia type « Ø=Üá »).
  const clean = (s) => String(s == null ? "" : s).replace(/[^\x00-\xFF]/g, "").replace(/[ \t]+/g, " ").trim();

  y = 18;
  doc.setTextColor(...INK); doc.setFont("helvetica", "bold"); doc.setFontSize(18);
  doc.text("APESPOT WI-FI", pageW / 2, y, { align: "center" }); y += 6;
  doc.setFont("helvetica", "normal"); doc.setFontSize(11); doc.setTextColor(...MUTE);
  doc.text("Bilan complet", pageW / 2, y, { align: "center" }); y += 5;
  doc.setFontSize(9.5);
  const dateGen = new Date().toLocaleDateString("fr-FR", { day: "2-digit", month: "2-digit", year: "numeric" });
  doc.text(`${bc.scopeLabel}  ·  Généré le ${dateGen}`, pageW / 2, y, { align: "center" }); y += 5;
  doc.setDrawColor(62, 216, 195); doc.setLineWidth(0.8);
  doc.line(pageW / 2 - 18, y, pageW / 2 + 18, y); y += 10;

  // Cartes résumé
  const cards = [
    [fmtFCFAForPdf(bc.recettes), "Recettes"],
    [fmtFCFAForPdf(bc.depenses.total), "Dépenses"],
    [fmtFCFAForPdf(bc.benefice), "Bénéfice net"],
    [bc.marge + "%", "Marge"],
  ];
  const cardW = (contentW - 8) / 2, cardH = 16;
  cards.forEach(([n, l], i) => {
    const cx = marginX + (i % 2) * (cardW + 8);
    const cy = y + Math.floor(i / 2) * (cardH + 6);
    doc.setDrawColor(...LINE); doc.setLineWidth(0.3); doc.roundedRect(cx, cy, cardW, cardH, 2, 2);
    doc.setFont("helvetica", "bold"); doc.setFontSize(14); doc.setTextColor(...INK);
    doc.text(String(n), cx + 5, cy + 8);
    doc.setFont("helvetica", "normal"); doc.setFontSize(8.5); doc.setTextColor(...MUTE);
    doc.text(l.toUpperCase(), cx + 5, cy + 13);
  });
  y += cardH * 2 + 6 + 8;

  const sectionTitle = (title) => {
    ensure(14);
    doc.setFont("helvetica", "bold"); doc.setFontSize(10); doc.setTextColor(...MUTE);
    doc.text(title.toUpperCase(), marginX, y); y += 2;
    doc.setDrawColor(...LINE); doc.setLineWidth(0.3); doc.line(marginX, y, marginX + contentW, y); y += 5;
  };
  const table = (cols, rows, { totalRow } = {}) => {
    const headH = 8, lineH = 4.2, padV = 2.6; // hauteur de ligne AUTOMATIQUE (évite les chevauchements)
    const xs = []; let acc = marginX; cols.forEach((c) => { xs.push(acc); acc += c.w * contentW; });
    const drawHeader = () => {
      doc.setFillColor(...HEAD); doc.rect(marginX, y, contentW, headH, "F");
      doc.setFont("helvetica", "bold"); doc.setFontSize(8.5); doc.setTextColor(...MUTE);
      cols.forEach((c, i) => { const tx = c.align === "right" ? xs[i] + c.w * contentW - 3 : xs[i] + 3; doc.text(c.header.toUpperCase(), tx, y + 5.4, { align: c.align === "right" ? "right" : "left" }); });
      doc.setDrawColor(...LINE); doc.setLineWidth(0.3); doc.line(marginX, y + headH, marginX + contentW, y + headH); y += headH;
    };
    ensure(headH + lineH + padV); drawHeader();
    const drawRow = (cells, { bold, fill } = {}) => {
      doc.setFont("helvetica", bold ? "bold" : "normal"); doc.setFontSize(8.5);
      // Découpe chaque cellule en lignes selon la largeur de sa colonne, puis
      // calcule la hauteur de la ligne d'après la cellule la plus haute.
      const wrapped = cells.map((cell, i) => doc.splitTextToSize(String(cell.t == null ? "" : cell.t), cols[i].w * contentW - 6));
      const nLines = Math.max(1, ...wrapped.map((w) => w.length));
      const rowH = nLines * lineH + padV;
      if (y + rowH > bottomLimit) { newPage(); drawHeader(); doc.setFont("helvetica", bold ? "bold" : "normal"); doc.setFontSize(8.5); }
      if (fill) { doc.setFillColor(...ZEBRA); doc.rect(marginX, y, contentW, rowH, "F"); }
      cells.forEach((cell, i) => {
        doc.setTextColor(...(cell.color || INK));
        const c = cols[i];
        const tx = c.align === "right" ? xs[i] + c.w * contentW - 3 : xs[i] + 3;
        doc.text(wrapped[i], tx, y + lineH, { align: c.align === "right" ? "right" : "left" });
      });
      doc.setDrawColor(...LINE); doc.setLineWidth(0.2); doc.line(marginX, y + rowH, marginX + contentW, y + rowH); y += rowH;
    };
    rows.forEach((r, i) => drawRow(r, { fill: i % 2 === 0 }));
    if (totalRow) drawRow(totalRow, { bold: true, fill: true });
    y += 8;
  };

  // Rentabilité
  sectionTitle("Rentabilité");
  table([{ w: 0.70, header: "Poste" }, { w: 0.30, header: "Montant", align: "right" }], [
    [{ t: "Recettes (abonnements)" }, { t: fmtFCFAForPdf(bc.recettes), align: "right" }],
    [{ t: `Carburant (${bc.depenses.fuelCount})` }, { t: "- " + fmtFCFAForPdf(bc.depenses.fuelTotal), color: RED, align: "right" }],
    [{ t: `Perdiem (${bc.depenses.perdiemCount})` }, { t: "- " + fmtFCFAForPdf(bc.depenses.perdiemTotal), color: RED, align: "right" }],
    [{ t: `Lignes Internet (${bc.depenses.lignesCount})` }, { t: "- " + fmtFCFAForPdf(bc.depenses.lignesTotal), color: RED, align: "right" }],
    [{ t: `Autres dépenses (${bc.depenses.autresCount})` }, { t: "- " + fmtFCFAForPdf(bc.depenses.autresTotal), color: RED, align: "right" }],
  ], { totalRow: [{ t: `Bénéfice net  ·  marge ${bc.marge}%` }, { t: fmtFCFAForPdf(bc.benefice), align: "right", color: bc.benefice < 0 ? RED : GREEN }] });

  // État du parc clients
  sectionTitle("Clients");
  table([{ w: 0.70, header: "Indicateur" }, { w: 0.30, header: "Valeur", align: "right" }], [
    [{ t: "Clients au total" }, { t: String(bc.clients.total), align: "right" }],
    [{ t: "À jour" }, { t: String(bc.clients.nbAJour), align: "right", color: GREEN }],
    [{ t: "Expirés" }, { t: String(bc.clients.nbExpire), align: "right", color: RED }],
    [{ t: "Réabonnements (période)" }, { t: String(bc.reabo.nbReabo), align: "right" }],
    [{ t: "Taux de réabonnement" }, { t: bc.reabo.taux == null ? "—" : bc.reabo.taux + "%", align: "right" }],
    [{ t: "Manque à gagner estimé (expirés)" }, { t: fmtFCFAForPdf(bc.manqueAGagner), align: "right", color: RED }],
    [{ t: "Jours offerts (bonus)" }, { t: String(bc.bonus?.jours || 0) + " j", align: "right" }],
  ]);

  // Caisse
  sectionTitle("Caisse (actuelle)");
  table([{ w: 0.70, header: "Poste" }, { w: 0.30, header: "Montant", align: "right" }], [
    [{ t: "Total encaissé" }, { t: fmtFCFAForPdf(bc.caisse.totalEncaisse), align: "right" }],
    [{ t: "Déjà versé" }, { t: "- " + fmtFCFAForPdf(bc.caisse.totalVerse), align: "right" }],
  ], { totalRow: [{ t: "Reste à verser" }, { t: fmtFCFAForPdf(bc.caisse.resteAVerser), align: "right" }] });

  // Paiements détaillés
  sectionTitle(`Paiements détaillés (${bc.nbPaiements})`);
  const payCols = [{ w: 0.13, header: "Date" }, { w: 0.26, header: "Client" }, { w: 0.16, header: "Mode" }, { w: 0.15, header: "Montant", align: "right" }, { w: 0.30, header: "Note" }];
  if (bc.paiements.length === 0) table(payCols, [[{ t: "Aucun paiement.", color: MUTE }, { t: "" }, { t: "" }, { t: "" }, { t: "" }]]);
  else table(payCols, bc.paiements.map((p) => [{ t: fmtDate(p.date) }, { t: clean(p.clientNom) || "-" }, { t: clean(p.mode) || "-" }, { t: fmtFCFAForPdf(p.montant), align: "right" }, { t: clean(p.note) || "-" }]),
    { totalRow: [{ t: "Total" }, { t: "" }, { t: "" }, { t: fmtFCFAForPdf(bc.recettes), align: "right" }, { t: "" }] });

  // Dépenses détaillées
  sectionTitle(`Dépenses détaillées`);
  const depCols = [{ w: 0.15, header: "Date" }, { w: 0.60, header: "Poste" }, { w: 0.25, header: "Montant", align: "right" }];
  if (bc.depenses.detail.length === 0) table(depCols, [[{ t: "Aucune dépense.", color: MUTE }, { t: "" }, { t: "" }]]);
  else table(depCols, bc.depenses.detail.map((d) => [{ t: d.date ? fmtDate(d.date) : "-" }, { t: clean(d.label) }, { t: "- " + fmtFCFAForPdf(d.montant), color: RED, align: "right" }]),
    { totalRow: [{ t: "Total dépenses" }, { t: "" }, { t: fmtFCFAForPdf(bc.depenses.total), align: "right" }] });

  // Jours offerts (bonus) — information, n'entre pas dans la caisse
  sectionTitle(`Jours offerts - bonus (${bc.bonus?.count || 0})`);
  const bonCols = [{ w: 0.20, header: "Date" }, { w: 0.45, header: "Client" }, { w: 0.20, header: "Par" }, { w: 0.15, header: "Jours", align: "right" }];
  const bonDetail = bc.bonus?.detail || [];
  if (bonDetail.length === 0) table(bonCols, [[{ t: "Aucun bonus sur cette periode.", color: MUTE }, { t: "" }, { t: "" }, { t: "" }]]);
  else table(bonCols, bonDetail.map((b) => [{ t: b.date ? fmtDate(b.date) : "-" }, { t: clean(b.nom) || "-" }, { t: clean(b.par) || "-" }, { t: String(b.jours) + " j", align: "right" }]),
    { totalRow: [{ t: "Total jours offerts" }, { t: "" }, { t: "" }, { t: String(bc.bonus?.jours || 0) + " j", align: "right" }] });

  // Clients expirés
  sectionTitle(`Clients expirés (${bc.clients.nbExpire})`);
  const expCols = [{ w: 0.45, header: "Client" }, { w: 0.35, header: "Offre" }, { w: 0.20, header: "Expiré le", align: "right" }];
  if (bc.clients.expiredList.length === 0) table(expCols, [[{ t: "Aucun client expiré.", color: GREEN }, { t: "" }, { t: "" }]]);
  else table(expCols, bc.clients.expiredList.map((c) => [{ t: clean(c.nom) || "-" }, { t: clean(c.offre) || "-" }, { t: c.dateExp ? fmtDate(c.dateExp) : "-", align: "right" }]));

  const pages = doc.internal.getNumberOfPages();
  for (let i = 1; i <= pages; i++) {
    doc.setPage(i);
    doc.setFont("helvetica", "italic"); doc.setFontSize(8); doc.setTextColor(...MUTE);
    doc.text("APESPOT WI-FI · Bilan complet", pageW / 2, pageH - 10, { align: "center" });
    doc.text(`Page ${i} / ${pages}`, pageW - marginX, pageH - 10, { align: "right" });
  }
  doc.save(`bilan_apespot_${new Date().toISOString().slice(0, 10)}.pdf`);
}

function normalizePhone(raw) {
  let d = (raw || "").replace(/[^\d]/g, "");
  if (!d) return "";
  if (d.startsWith("00")) d = d.slice(2);
  if (d.length === 8) return "228" + d; // numéro local togolais sans indicatif
  return d; // suppose que l'indicatif est déjà inclus
}

// Ouvre WhatsApp de façon fiable. window.open(_blank) est souvent bloqué sur
// mobile (le nouvel onglet ne s'ouvre pas → « rien ne se passe ») : on bascule
// alors dans l'onglet courant, ce qui lance WhatsApp à coup sûr.
function ouvrirWhatsApp(url) {
  let w = null;
  try { w = window.open(url, "_blank"); } catch { w = null; }
  if (!w || w.closed || typeof w.closed === "undefined") {
    window.location.href = url;
  }
}

// Récupère la position de façon FIABLE, surtout en intérieur (chez le client,
// près du routeur) où le GPS haute précision peut dépasser 10 s. On tente
// d'abord la haute précision avec un délai généreux ; si ça échoue/traîne, on
// retombe sur une localisation réseau/cellule (moins précise mais rapide) au
// lieu d'abandonner. Renvoie une Promise<GeolocationPosition>.
function obtenirPositionFiable() {
  return new Promise((resolve, reject) => {
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      reject({ code: 0, message: "Géolocalisation indisponible" });
      return;
    }
    navigator.geolocation.getCurrentPosition(
      resolve,
      (err1) => {
        // 2e essai plus permissif : réseau/cellule, tolère un point récent
        // (mieux qu'un échec total en intérieur).
        navigator.geolocation.getCurrentPosition(
          resolve,
          () => reject(err1),
          { enableHighAccuracy: false, timeout: 12000, maximumAge: 60000 }
        );
      },
      // Primaire : position FRAÎCHE et haute précision (maximumAge 0), avec un
      // délai généreux pour laisser le temps au GPS de capter en intérieur.
      // Fraîche = pas de risque de récupérer une position « prise ailleurs ».
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 }
    );
  });
}

// Message clair selon le code d'erreur de géolocalisation.
function messageErreurGeoloc(err) {
  if (err && err.code === 1) return "Autorisation de localisation refusée — active-la pour l'application dans les réglages du navigateur.";
  if (err && err.code === 2) return "Position indisponible — vérifie que le GPS du téléphone est activé.";
  if (err && err.code === 3) return "Le GPS met trop de temps — réessaie près d'une fenêtre ou en extérieur.";
  return "Impossible de récupérer ta position. Vérifie que la localisation est activée.";
}

// Aperçu de relance : reproduit À L'IDENTIQUE le modèle officiel réellement
// envoyé (selon le nombre de jours avant/après expiration). Le vrai envoi se
// fait côté serveur via ces mêmes modèles validés par Meta.
function buildWaMessage(c) {
  const { jours } = computeStatus(c.dateExp);
  const dateTxt = fmtDate(c.dateExp);
  const nom = c.nom;
  const code = c.accessCode || "(demande ton code à APESPOT WI-FI)";

  if (jours < 0) {
    // rappel_expire
    return [
      `Bonjour ${nom},`,
      `Votre abonnement APESPOT WiFi a expiré.`,
      `Renouvelez avec ${code} via votre espace client pour retrouver votre connexion`,
    ].join("\n");
  }
  if (jours === 0) {
    // rappel_jourj
    return [
      `Bonjour ${nom},`,
      `Votre abonnement APESPOT WiFi expire aujourd'hui.`,
      `Renouvelez vite avec ${code} via votre espace client pour éviter la coupure`,
    ].join("\n");
  }
  if (jours === 1) {
    // rappel_veille
    return [
      `Bonjour ${nom},`,
      `Votre abonnement APESPOT WiFi expire demain.`,
      `Pensez à RENOUVELLER avec ${code} via votre espace client`,
    ].join("\n");
  }
  if (jours === 2) {
    // rappel_2jours
    return [
      `Bonjour ${nom},`,
      `Plus que 2 jours avant l'expiration de votre abonnement APESPOT WiFi.`,
      `Pensez à RENOUVELLER avec ${code} via votre espace client`,
    ].join("\n");
  }
  if (jours === 3) {
    // J-3 : aucun rappel officiel (règle APESPOT). Aperçu informatif seulement.
    return `À J-3, aucun rappel WhatsApp n'est envoyé (règle APESPOT).`;
  }
  if (jours === 4) {
    // rappel_abonnement_long
    return [
      `Bonjour ${nom},`,
      ``,
      `Votre abonnement WiFi APESPOT expire le ${dateTxt} (dans 4 jours).`,
      `Merci de penser au renouvellement pour éviter une coupure.`,
      ``,
      `Renouvelle via ${code}`,
      ``,
      `Merci pour la fidelité`,
    ].join("\n");
  }
  // jours >= 5 : client à jour — relance_a_jour
  return [
    `Bonjour ${nom}`,
    ``,
    `Votre abonnement WiFi APESPOT est à jour jusqu'au ${dateTxt}.`,
    `Merci de votre confiance !`,
    ``,
    `Gérez votre abonnement via https://apespot-wifi.vercel.app avec ${code} dans l'espace CLIENT`,
  ].join("\n");
}

function loadLocal(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (raw) return JSON.parse(raw);
  } catch (e) {
    /* ignore */
  }
  return fallback;
}

function saveLocal(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (e) {
    /* storage full or unavailable */
  }
}

// ---- Supabase mapping helpers (DB uses snake_case, app state uses camelCase) ----
const rowToClient = (r) => ({ id: r.id, nom: r.nom, offre: r.offre, telephone: r.telephone, serveur: r.serveur, pppoeLogin: r.pppoe_login, latitude: r.latitude, longitude: r.longitude, dateExp: r.date_exp, previousDateExp: r.previous_date_exp, renewedAt: r.renewed_at, renewedBy: r.renewed_by || null, accessCode: r.access_code, relanceLe: r.relance_le });
const clientToRow = (c) => ({ nom: c.nom, offre: c.offre, telephone: c.telephone || null, serveur: c.serveur || null, pppoe_login: c.pppoeLogin || null, latitude: c.latitude ?? null, longitude: c.longitude ?? null, date_exp: c.dateExp || null, previous_date_exp: c.previousDateExp || null, renewed_at: c.renewedAt || null, renewed_by: c.renewedBy || null, access_code: c.accessCode || null });

const rowToPayment = (r) => ({
  id: r.id,
  clientNom: r.client_nom,
  montant: r.montant,
  mode: r.mode,
  date: r.date,
  newExpiration: r.new_expiration,
  note: r.note,
  receiptPath: r.receipt_path,
  receiptName: r.receipt_name,
  verse: r.verse === true,
  encaissePar: r.encaisse_par || null,
  equipeAlertee: r.equipe_alertee === true,
});
const paymentToRow = (p) => ({
  client_nom: p.clientNom,
  montant: p.montant,
  mode: p.mode,
  date: p.date,
  new_expiration: p.newExpiration || null,
  note: p.note || null,
  receipt_path: p.receiptPath || null,
  receipt_name: p.receiptName || null,
  encaisse_par: p.encaissePar || null,
});

// ---- Versements (caisse) ----
const rowToVersement = (r) => ({
  id: r.id,
  versePar: r.verse_par || null,
  verseParId: r.verse_par_id || null,
  montant: r.montant,
  date: r.date,
  recuPar: r.recu_par || null,
  note: r.note || null,
  createdAt: r.created_at,
});
const versementToRow = (v) => ({
  verse_par: v.versePar || null,
  verse_par_id: v.verseParId || null,
  montant: v.montant,
  date: v.date,
  recu_par: v.recuPar || null,
  note: v.note || null,
});

const rowToMessage = (r) => ({ id: r.id, clientId: r.client_id, clientNom: r.client_nom, sender: r.sender, body: r.body, read: r.read ?? false, createdAt: r.created_at });
const messageToRow = (m) => ({ client_id: m.clientId || null, client_nom: m.clientNom, sender: m.sender, body: m.body });

const rowToUser = (r) => ({ id: r.id, nom: r.nom, role: r.role, pin: r.pin, telephone: r.telephone || "", isPrincipal: r.is_principal ?? false, createdAt: r.created_at });
const userToRow = (u) => ({ nom: u.nom, role: u.role, pin: u.pin, telephone: u.telephone ? u.telephone.trim() : null });

const rowToTicketDuration = (r) => ({ id: r.id, label: r.label, sortOrder: r.sort_order });
const ticketDurationToRow = (d) => ({ label: d.label, sort_order: d.sortOrder ?? 0 });

const rowToTicketRequest = (r) => ({
  id: r.id,
  clientId: r.client_id,
  clientNom: r.client_nom,
  note: r.note,
  status: r.status,
  filePath: r.file_path,
  fileName: r.file_name,
  readyAt: r.ready_at,
  createdAt: r.created_at,
});
const ticketRequestToRow = (r) => ({
  client_id: r.clientId || null,
  client_nom: r.clientNom,
  note: r.note || null,
  status: r.status || "pending",
  file_path: r.filePath || null,
  file_name: r.fileName || null,
  ready_at: r.readyAt || null,
});

const rowToPaymentRequest = (r) => ({
  id: r.id,
  clientId: r.client_id,
  clientNom: r.client_nom,
  montant: r.montant,
  mode: r.mode,
  note: r.note,
  status: r.status,
  rejectReason: r.reject_reason,
  createdAt: r.created_at,
});
const paymentRequestToRow = (r) => ({
  client_id: r.clientId || null,
  client_nom: r.clientNom,
  montant: r.montant,
  mode: r.mode,
  note: r.note || null,
  status: r.status || "pending",
  reject_reason: r.rejectReason || null,
});

const rowToComplaint = (r) => ({
  id: r.id,
  clientId: r.client_id,
  clientNom: r.client_nom,
  reason: r.reason,
  dateDebut: r.date_debut,
  localisation: r.localisation,
  latitude: r.latitude,
  longitude: r.longitude,
  description: r.description,
  status: r.status,
  read: r.read ?? false,
  approvalStatus: r.approval_status || "none", // none | requested | approved | refused
  technicienStartLat: r.technicien_start_lat,
  technicienStartLng: r.technicien_start_lng,
  technicienComment: r.technicien_comment,
  resolvedAt: r.resolved_at,
  createdAt: r.created_at,
});
const complaintToRow = (c) => ({
  client_id: c.clientId || null,
  client_nom: c.clientNom,
  reason: c.reason,
  date_debut: c.dateDebut || null,
  localisation: c.localisation || null,
  latitude: c.latitude ?? null,
  longitude: c.longitude ?? null,
  description: c.description || null,
  status: c.status || "nouveau",
  read: c.read ?? false,
  approval_status: c.approvalStatus || "none",
});

// Une table qui échoue (réseau coupé, 401...) renvoie null — surtout PAS une
// liste vide : sinon le rafraîchissement automatique écraserait tout l'écran
// avec du vide au moindre incident réseau. L'appelant conserve alors les
// données précédentes quand la valeur est null.
async function safeFetch(label, fn) {
  try {
    return await fn();
  } catch (e) {
    console.error(`Chargement "${label}" échoué :`, e);
    return null;
  }
}

async function fetchClients() {
  // Plus aucune ré-insertion de données de démonstration ici : une table
  // vide reste vide (sinon les clients de démo réapparaissaient tout seuls
  // après que l'admin les ait supprimés, et deux sessions ouvertes sur une
  // table vide les inséraient en double).
  const data = await sbFetch("wifi_clients?select=*&order=date_exp.asc.nullslast");
  return (data || []).map(rowToClient);
}

async function fetchPayments() {
  const data = await sbFetch("wifi_payments?select=*&order=date.desc");
  return (data || []).map(rowToPayment);
}

async function fetchVersements() {
  const data = await sbFetch("wifi_versements?select=*&order=date.desc");
  return (data || []).map(rowToVersement);
}
async function insertVersementRow(v) {
  const data = await sbFetch("wifi_versements", { method: "POST", body: JSON.stringify(versementToRow(v)) });
  return rowToVersement(data[0]);
}
async function deleteVersementRow(id) {
  await sbFetch(`wifi_versements?id=eq.${id}`, { method: "DELETE" });
}

async function fetchMessages() {
  const data = await sbFetch("wifi_messages?select=*&order=created_at.asc");
  return (data || []).map(rowToMessage);
}

async function fetchComplaints() {
  const data = await sbFetch("wifi_complaints?select=*&order=created_at.desc");
  return (data || []).map(rowToComplaint);
}

async function fetchUsers() {
  // Le premier compte Admin est créé côté serveur au premier démarrage
  // (api/login.js, PIN 2580) : plus de ré-création automatique ici, qui
  // recréait un Admin/Technicien par défaut après chaque suppression.
  const data = await sbFetch("wifi_users?select=*&order=created_at.asc");
  return (data || []).map(rowToUser);
}

async function fetchPaymentRequests() {
  const data = await sbFetch("wifi_payment_requests?select=*&order=created_at.desc");
  return (data || []).map(rowToPaymentRequest);
}

async function fetchTicketRequests() {
  const data = await sbFetch("wifi_ticket_requests?select=*&order=created_at.desc");
  return (data || []).map(rowToTicketRequest);
}

const rowToActivityLog = (r) => ({ id: r.id, actorNom: r.actor_nom, actorRole: r.actor_role, action: r.action, details: r.details, createdAt: r.created_at });
async function fetchActivityLog(limit = 200) {
  const data = await sbFetch(`wifi_activity_log?select=*&order=created_at.desc&limit=${limit}`);
  return (data || []).map(rowToActivityLog);
}
async function insertActivityLogRow(entry) {
  await sbFetch("wifi_activity_log", {
    method: "POST",
    body: JSON.stringify({ actor_nom: entry.actorNom || null, actor_role: entry.actorRole || null, action: entry.action, details: entry.details || null }),
  });
}

async function fetchSettings() {
  const data = await sbFetch("wifi_settings?select=*");
  const map = {};
  (data || []).forEach((r) => { map[r.key] = r.value; });
  return map;
}
async function saveSetting(key, value) {
  await sbFetch("wifi_settings", {
    method: "POST",
    headers: { Prefer: "resolution=merge-duplicates,return=representation" },
    body: JSON.stringify({ key, value }),
  });
}

const rowToFuelExpense = (r) => ({
  id: r.id,
  complaintId: r.complaint_id,
  technicienId: r.technicien_id,
  technicienNom: r.technicien_nom,
  clientNom: r.client_nom,
  distanceKm: r.distance_km,
  montant: r.montant,
  status: r.status,
  approvalStatus: r.approval_status || "approved",
  decidedBy: r.decided_by || null,
  decidedAt: r.decided_at || null,
  rejetMotif: r.rejet_motif || null,
  createdAt: r.created_at,
  paidAt: r.paid_at,
});
async function fetchFuelExpenses() {
  const data = await sbFetch("wifi_fuel_expenses?select=*&order=created_at.desc");
  return (data || []).map(rowToFuelExpense);
}
async function insertFuelExpenseRow(e) {
  const data = await sbFetch("wifi_fuel_expenses", {
    method: "POST",
    body: JSON.stringify({
      complaint_id: e.complaintId || null,
      technicien_id: e.technicienId || null,
      technicien_nom: e.technicienNom,
      client_nom: e.clientNom || null,
      distance_km: e.distanceKm,
      montant: e.montant,
      status: "a_payer",
      approval_status: e.approvalStatus || "approved",
    }),
  });
  return rowToFuelExpense(data[0]);
}
async function deleteFuelExpenseRow(id) {
  await sbFetch(`wifi_fuel_expenses?id=eq.${id}`, { method: "DELETE" });
}
async function deletePerdiemRow(id) {
  await sbFetch(`wifi_perdiem?id=eq.${id}`, { method: "DELETE" });
}
async function markFuelExpensePaidRow(id) {
  await sbFetch(`wifi_fuel_expenses?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ status: "paye", paid_at: new Date().toISOString() }) });
}

// ---- Lignes de dépenses récurrentes ----
const rowToExpenseLine = (r) => ({ id: r.id, nom: r.nom, montant: r.montant, dateExp: r.date_exp, note: r.note, lastPaidMonth: r.last_paid_month, previousDateExp: r.previous_date_exp, paidActionAt: r.paid_action_at, totalPaid: Number(r.total_paid) || 0, createdAt: r.created_at });
const expenseLineToRow = (l) => ({ nom: l.nom, montant: l.montant, date_exp: l.dateExp || null, note: l.note || null });
async function fetchExpenseLines() {
  const data = await sbFetch("wifi_expense_lines?select=*&order=created_at.asc");
  return (data || []).map(rowToExpenseLine);
}
async function insertExpenseLineRow(l) {
  const data = await sbFetch("wifi_expense_lines", { method: "POST", body: JSON.stringify(expenseLineToRow(l)) });
  return rowToExpenseLine(data[0]);
}
async function updateExpenseLineRow(id, l) {
  await sbFetch(`wifi_expense_lines?id=eq.${id}`, { method: "PATCH", body: JSON.stringify(expenseLineToRow(l)) });
}
async function deleteExpenseLineRow(id) {
  await sbFetch(`wifi_expense_lines?id=eq.${id}`, { method: "DELETE" });
}
async function markLinePaidRow(id, month, newDateExp, previousDateExp, newTotalPaid) {
  await sbFetch(`wifi_expense_lines?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ last_paid_month: month, date_exp: newDateExp || null, previous_date_exp: previousDateExp || null, paid_action_at: new Date().toISOString(), total_paid: newTotalPaid }) });
}
async function undoLinePaymentRow(id, previousDateExp, newTotalPaid) {
  await sbFetch(`wifi_expense_lines?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ last_paid_month: null, date_exp: previousDateExp, previous_date_exp: null, paid_action_at: null, total_paid: newTotalPaid }) });
}

// ---- Perdiem ----
const rowToPerdiem = (r) => ({ id: r.id, personneId: r.personne_id, personneNom: r.personne_nom, montant: r.montant, note: r.note, status: r.status, approvalStatus: r.approval_status || "approved", decidedBy: r.decided_by || null, decidedAt: r.decided_at || null, rejetMotif: r.rejet_motif || null, createdAt: r.created_at, paidAt: r.paid_at });
async function fetchPerdiem() {
  const data = await sbFetch("wifi_perdiem?select=*&order=created_at.desc");
  return (data || []).map(rowToPerdiem);
}
async function insertPerdiemRow(p) {
  const data = await sbFetch("wifi_perdiem", { method: "POST", body: JSON.stringify({ personne_id: p.personneId || null, personne_nom: p.personneNom, montant: p.montant, note: p.note || null, status: "a_payer", approval_status: p.approvalStatus || "approved" }) });
  return rowToPerdiem(data[0]);
}
async function markPerdiemPaidRow(id) {
  await sbFetch(`wifi_perdiem?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ status: "paye", paid_at: new Date().toISOString() }) });
}
async function updatePerdiemRow(id, p) {
  await sbFetch(`wifi_perdiem?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ personne_id: p.personneId || null, personne_nom: p.personneNom, montant: p.montant, note: p.note || null }) });
}

// ---- Autres dépenses ----
const rowToOtherExpense = (r) => ({ id: r.id, description: r.description, montant: r.montant, approvalStatus: r.approval_status || "approved", decidedBy: r.decided_by || null, decidedAt: r.decided_at || null, rejetMotif: r.rejet_motif || null, createdAt: r.created_at, createdById: r.created_by_id || null, createdByNom: r.created_by_nom || null });
async function fetchOtherExpenses() {
  const data = await sbFetch("wifi_other_expenses?select=*&order=created_at.desc");
  return (data || []).map(rowToOtherExpense);
}
async function insertOtherExpenseRow(e) {
  const data = await sbFetch("wifi_other_expenses", { method: "POST", body: JSON.stringify({ description: e.description, montant: e.montant, approval_status: e.approvalStatus || "approved", created_by_id: e.createdById || null, created_by_nom: e.createdByNom || null }) });
  return rowToOtherExpense(data[0]);
}
async function updateOtherExpenseRow(id, e) {
  await sbFetch(`wifi_other_expenses?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ description: e.description, montant: e.montant }) });
}
async function deleteOtherExpenseRow(id) {
  await sbFetch(`wifi_other_expenses?id=eq.${id}`, { method: "DELETE" });
}

// Validation des dépenses par l'admin principal : approuver / rejeter.
// table = wifi_fuel_expenses | wifi_perdiem | wifi_other_expenses
async function setExpenseApprovalRow(table, id, status, by, motif) {
  await sbFetch(`${table}?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ approval_status: status, decided_by: by || null, decided_at: new Date().toISOString(), rejet_motif: status === "rejected" ? (motif || null) : null }) });
}

async function fetchTicketDurations() {
  const data = await sbFetch("wifi_ticket_durations?select=*&order=sort_order.asc");
  if (data && data.length) return data.map(rowToTicketDuration);

  // Table vide : on importe les durées par défaut une seule fois.
  const seedRows = ["1h", "3h", "6h", "12h", "24h"].map((label, i) => ({ label, sort_order: i }));
  const inserted = await sbFetch("wifi_ticket_durations", { method: "POST", body: JSON.stringify(seedRows) });
  return (inserted || []).map(rowToTicketDuration);
}

async function insertClientRow(c) {
  const data = await sbFetch("wifi_clients", { method: "POST", body: JSON.stringify(clientToRow(c)) });
  return rowToClient(data[0]);
}
async function updateClientRow(id, c) {
  await sbFetch(`wifi_clients?id=eq.${id}`, { method: "PATCH", body: JSON.stringify(clientToRow(c)) });
}
async function deleteClientRow(id) {
  await sbFetch(`wifi_clients?id=eq.${id}`, { method: "DELETE" });
}

async function insertPaymentRow(p) {
  const data = await sbFetch("wifi_payments", { method: "POST", body: JSON.stringify(paymentToRow(p)) });
  return rowToPayment(data[0]);
}
async function updatePaymentRow(id, p) {
  await sbFetch(`wifi_payments?id=eq.${id}`, { method: "PATCH", body: JSON.stringify(paymentToRow(p)) });
}
async function deletePaymentRow(id) {
  await sbFetch(`wifi_payments?id=eq.${id}`, { method: "DELETE" });
}
async function setPaymentVerseRow(id, verse) {
  await sbFetch(`wifi_payments?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ verse }) });
}

async function insertMessageRow(m) {
  const data = await sbFetch("wifi_messages", { method: "POST", body: JSON.stringify(messageToRow(m)) });
  return rowToMessage(data[0]);
}
async function markClientMessagesReadRow(clientId, clientNom) {
  const filter = clientId ? `client_id=eq.${clientId}` : `client_nom=eq.${encodeURIComponent(clientNom)}`;
  await sbFetch(`wifi_messages?${filter}&sender=eq.company&read=eq.false`, { method: "PATCH", body: JSON.stringify({ read: true }) });
}
async function markStaffMessagesReadRow(clientNom) {
  await sbFetch(`wifi_messages?client_nom=eq.${encodeURIComponent(clientNom)}&sender=eq.client&read=eq.false`, { method: "PATCH", body: JSON.stringify({ read: true }) });
}

async function insertComplaintRow(c) {
  const data = await sbFetch("wifi_complaints", { method: "POST", body: JSON.stringify(complaintToRow(c)) });
  return rowToComplaint(data[0]);
}
async function updateComplaintRow(id, patch) {
  await sbFetch(`wifi_complaints?id=eq.${id}`, { method: "PATCH", body: JSON.stringify(patch) });
}

async function insertUserRow(u) {
  const data = await sbFetch("wifi_users", { method: "POST", body: JSON.stringify(userToRow(u)) });
  return rowToUser(data[0]);
}
async function updateUserRow(id, u) {
  await sbFetch(`wifi_users?id=eq.${id}`, { method: "PATCH", body: JSON.stringify(userToRow(u)) });
}
async function deleteUserRow(id) {
  await sbFetch(`wifi_users?id=eq.${id}`, { method: "DELETE" });
}

async function insertPaymentRequestRow(r) {
  const data = await sbFetch("wifi_payment_requests", { method: "POST", body: JSON.stringify(paymentRequestToRow(r)) });
  return rowToPaymentRequest(data[0]);
}
async function updatePaymentRequestRow(id, patch) {
  await sbFetch(`wifi_payment_requests?id=eq.${id}`, { method: "PATCH", body: JSON.stringify(patch) });
}

async function insertTicketRequestRow(r) {
  const data = await sbFetch("wifi_ticket_requests", { method: "POST", body: JSON.stringify(ticketRequestToRow(r)) });
  return rowToTicketRequest(data[0]);
}
async function updateTicketRequestRow(id, patch) {
  await sbFetch(`wifi_ticket_requests?id=eq.${id}`, { method: "PATCH", body: JSON.stringify(patch) });
}
async function deleteTicketRequestRow(id) {
  await sbFetch(`wifi_ticket_requests?id=eq.${id}`, { method: "DELETE" });
}

async function insertTicketDurationRow(d) {
  const data = await sbFetch("wifi_ticket_durations", { method: "POST", body: JSON.stringify(ticketDurationToRow(d)) });
  return rowToTicketDuration(data[0]);
}
async function updateTicketDurationRow(id, d) {
  await sbFetch(`wifi_ticket_durations?id=eq.${id}`, { method: "PATCH", body: JSON.stringify(ticketDurationToRow(d)) });
}
async function deleteTicketDurationRow(id) {
  await sbFetch(`wifi_ticket_durations?id=eq.${id}`, { method: "DELETE" });
}

// -------------------- Small reusable bits --------------------

function SignalBars({ statut }) {
  const cls =
    statut === "EXPIRE" ? "red" : statut === "ATTENTION" ? "amber" : statut === "OK" ? "green" : "na";
  return (
    <span className={`signal ${cls}`}>
      <i /><i /><i /><i />
    </span>
  );
}

function Badge({ statut }) {
  return <span className={`badge ${statut}`}>{statut === "NA" ? "N/A" : statut}</span>;
}

// Petit badge de statut de validation d'une dépense (rien pour « approved »).
function ApprovalTag({ status, motif }) {
  if (status === "pending") return <span style={{ fontSize: 10.5, fontWeight: 700, color: "#e8a33d", background: "rgba(232,163,61,.14)", padding: "2px 7px", borderRadius: 6, whiteSpace: "nowrap" }}>⏳ À valider</span>;
  if (status === "rejected") return <span title={motif || ""} style={{ fontSize: 10.5, fontWeight: 700, color: "var(--red)", background: "var(--red-dim)", padding: "2px 7px", borderRadius: 6 }}>✕ Rejetée{motif ? ` · ${motif}` : ""}</span>;
  return null;
}

function NewComplaintModal({ newComplaintModal, setNewComplaintModal, clients, saveNewComplaint }) {
  if (!newComplaintModal) return null;
  const client = clients.find((c) => c.nom.trim().toLowerCase() === (newComplaintModal.clientNom || "").trim().toLowerCase());
  return (
    <div className="overlay show" onClick={(e) => e.target.classList.contains("overlay") && setNewComplaintModal(null)}>
      <div className="modal">
        <h2 style={{ color: "#FFFFFF", fontWeight: 700 }}>Nouvelle réclamation</h2>
        <div style={{ fontSize: 11.5, color: "var(--text-faint)", marginBottom: 14 }}>
          Pour une intervention signalée hors application (appel, en personne...).
        </div>
        <div className="field">
          <label>Client</label>
          <input
            list="newComplaintClientsList"
            placeholder="Tape ou choisis un client"
            autoComplete="off"
            value={newComplaintModal.clientNom || ""}
            onChange={(e) => setNewComplaintModal({ ...newComplaintModal, clientNom: e.target.value })}
          />
          <datalist id="newComplaintClientsList">
            {clients.map((c) => <option key={c.id} value={c.nom} />)}
          </datalist>
          {newComplaintModal.clientNom && (
            <div style={{ fontSize: 11, color: client?.latitude != null ? "var(--green)" : "var(--amber)", marginTop: 6 }}>
              {client
                ? (client.latitude != null ? "✓ Position connue pour ce client" : "⚠ Aucune position connue — le carburant ne pourra pas être calculé sans elle")
                : "Nouveau nom — aucune fiche client correspondante trouvée"}
            </div>
          )}
        </div>
        <div className="field">
          <label>Motif</label>
          <input placeholder="Ex: Connexion lente" value={newComplaintModal.reason || ""} onChange={(e) => setNewComplaintModal({ ...newComplaintModal, reason: e.target.value })} />
        </div>
        <div className="field">
          <label>Depuis le (optionnel)</label>
          <DatePickerInput value={newComplaintModal.dateDebut} onChange={(e) => setNewComplaintModal({ ...newComplaintModal, dateDebut: e.target.value })} />
        </div>
        <div className="field">
          <label>Description (optionnel)</label>
          <textarea rows={3} placeholder="Détails de l'intervention à prévoir..." value={newComplaintModal.description || ""} onChange={(e) => setNewComplaintModal({ ...newComplaintModal, description: e.target.value })} />
        </div>
        <div className="modal-actions">
          <button className="btn-cancel" onClick={() => setNewComplaintModal(null)}>Annuler</button>
          <button className="btn-save" onClick={saveNewComplaint}>Créer la réclamation</button>
        </div>
      </div>
    </div>
  );
}

function ClientFormModal({ clientModal, setClientModal, closeClientModal, saveClientModal, busySaveClient, serveursExistants = [] }) {
  if (!clientModal) return null;
  const serveurVal = clientModal.serveur || "";
  const serveurNouveau = serveurVal !== "" && !serveursExistants.includes(serveurVal);
  const serveurSelect = serveurVal === "" ? "" : (serveurNouveau ? "__NOUVEAU__" : serveurVal);
  return (
    <div className="overlay show" onClick={(e) => e.target.classList.contains("overlay") && closeClientModal()}>
      <div className="modal modal-wide">
        <h2>{clientModal.editingId ? "Modifier le client" : "Nouveau client"}</h2>
        <div className="client-form-grid">
        <div className="field">
          <label>Nom du client</label>
          <input
            placeholder="Ex: KOFFI"
            value={clientModal.nom}
            onChange={(e) => {
              const nom = e.target.value;
              setClientModal((m) => ({ ...m, nom, accessCode: computeClientCode(nom, m.telephone) }));
            }}
          />
        </div>
        <div className="field">
          <label>Offre (vitesse)</label>
          <select value={clientModal.offreVitesse || ""} onChange={(e) => setClientModal({ ...clientModal, offreVitesse: e.target.value })}>
            <option value="">— Choisir la vitesse —</option>
            {PROFILS_VITESSE.map((v) => (
              <option key={v} value={v}>{v}</option>
            ))}
          </select>
        </div>
        <div className="field">
          <label>Prix (ou référence)</label>
          <input placeholder="Ex: 10 000F" value={clientModal.offrePrix || ""} onChange={(e) => setClientModal({ ...clientModal, offrePrix: e.target.value })} />
        </div>
        <div className="field">
          <label>Téléphone WhatsApp</label>
          <input
            type="tel"
            placeholder="Ex: 90 12 34 56 ou +228 90 12 34 56"
            value={clientModal.telephone}
            onChange={(e) => {
              const telephone = e.target.value;
              setClientModal((m) => ({ ...m, telephone, accessCode: computeClientCode(m.nom, telephone) }));
            }}
          />
          <div style={{ fontSize: 11, color: "var(--text-faint)", marginTop: 6 }}>
            Le code d'accès du client est calculé à partir des 4 derniers chiffres de ce numéro.
          </div>
        </div>
        <div className="field">
          <label>Serveur</label>
          <select
            value={serveurSelect}
            onChange={(e) => {
              const v = e.target.value;
              if (v === "__NOUVEAU__") setClientModal({ ...clientModal, serveur: "SERVEUR " });
              else setClientModal({ ...clientModal, serveur: v });
            }}
          >
            <option value="">— Choisir un serveur —</option>
            {serveursExistants.map((s) => <option key={s} value={s}>{s}</option>)}
            <option value="__NOUVEAU__">➕ Nouveau serveur…</option>
          </select>
          {(serveurNouveau || serveurSelect === "__NOUVEAU__") && (
            <input
              style={{ marginTop: 8 }}
              placeholder="Nom du nouveau serveur (ex: SERVEUR V13)"
              value={serveurVal}
              onChange={(e) => setClientModal({ ...clientModal, serveur: e.target.value })}
            />
          )}
          <div style={{ fontSize: 11, color: "var(--text-faint)", marginTop: 6 }}>
            Choisis un serveur existant, ou « ➕ Nouveau serveur » pour en créer un.
          </div>
        </div>
        <div className="field">
          <label>Login PPPoE (routeur)</label>
          <input placeholder="Ex: koffi-maison" value={clientModal.pppoeLogin || ""} onChange={(e) => setClientModal({ ...clientModal, pppoeLogin: e.target.value })} />
          <div style={{ fontSize: 11, color: "var(--text-faint)", marginTop: 6 }}>
            Le nom exact du compte PPPoE de ce client sur le MikroTik. Sert à le couper / le réactiver automatiquement à l'échéance. Laisse vide si le client n'est pas en PPPoE.
          </div>
        </div>
        <div className="field">
          <label>Position</label>
          {clientModal.latitude != null ? (
            <div style={{ fontSize: 12, color: "var(--green)", marginBottom: 8 }}>
              ✓ Position enregistrée ({clientModal.latitude.toFixed(5)}, {clientModal.longitude.toFixed(5)})
            </div>
          ) : (
            <div style={{ fontSize: 12, color: "var(--amber)", marginBottom: 8 }}>
              Aucune position enregistrée pour ce client.
            </div>
          )}
          <button
            type="button"
            className="btn-cancel"
            onClick={() => {
              if (!navigator.geolocation) return;
              navigator.geolocation.getCurrentPosition(
                (pos) => setClientModal((m) => ({ ...m, latitude: pos.coords.latitude, longitude: pos.coords.longitude })),
                () => {},
                { enableHighAccuracy: true, timeout: 10000 }
              );
            }}
          >
            📍 {clientModal.latitude != null ? "Mettre à jour ma position actuelle" : "Capturer ma position actuelle"}
          </button>
        </div>
        <div className="field">
          <label>Date d'expiration</label>
          <DatePickerInput value={clientModal.dateExp} onChange={(e) => setClientModal({ ...clientModal, dateExp: e.target.value })} />
          <div style={{ fontSize: 11, color: "var(--text-faint)", marginTop: 6 }}>
            Pour un nouveau client ou un compte importé depuis le routeur, +1 mois est proposé automatiquement — modifie si besoin.
          </div>
        </div>
        <div className="field">
          <label>Code d'accès client (espace personnel)</label>
          <div style={{ display: "flex", gap: 8 }}>
            <input
              style={{ fontFamily: "var(--mono)", letterSpacing: 2, fontWeight: 700 }}
              value={clientModal.accessCode}
              onChange={(e) => setClientModal({ ...clientModal, accessCode: e.target.value.toUpperCase() })}
            />
            <button
              type="button"
              className="btn-cancel"
              style={{ flex: "0 0 auto", padding: "0 14px" }}
              onClick={() => setClientModal((m) => ({ ...m, accessCode: computeClientCode(m.nom, m.telephone) }))}
            >
              ↻
            </button>
          </div>
          <div style={{ fontSize: 11, color: "var(--text-faint)", marginTop: 6 }}>
            Calculé automatiquement (4 derniers chiffres du téléphone + 2 premières lettres du nom). Transmets-le au client par WhatsApp — modifiable si besoin.
          </div>
        </div>
        </div>
        <div className="modal-actions">
          <button className="btn-cancel" onClick={closeClientModal}>Annuler</button>
          <button className="btn-save" disabled={busySaveClient} onClick={saveClientModal}>{busySaveClient ? "Enregistrement..." : "Enregistrer"}</button>
        </div>
      </div>
    </div>
  );
}

function MonArgentView({ authUser, fuelExpenses, perdiemExpenses }) {
  const [month, setMonth] = useState(() => new Date().toISOString().slice(0, 7));

  const myFuel = (fuelExpenses || []).filter(
    (f) => authUser && (f.technicienId === authUser.id || f.technicienNom === authUser.nom) && f.createdAt && f.createdAt.startsWith(month)
  );
  const myPerdiem = (perdiemExpenses || []).filter(
    (p) => authUser && (p.personneId === authUser.id || p.personneNom === authUser.nom) && p.createdAt && p.createdAt.startsWith(month)
  );

  const fuelTotal = myFuel.reduce((s, f) => s + (Number(f.montant) || 0), 0);
  const perdiemTotal = myPerdiem.reduce((s, p) => s + (Number(p.montant) || 0), 0);
  const total = fuelTotal + perdiemTotal;

  const combined = [
    ...myFuel.map((f) => ({ id: `f-${f.id}`, date: f.createdAt, motif: `🚗 Carburant → ${f.clientNom || "—"}`, montant: f.montant, status: f.status })),
    ...myPerdiem.map((p) => ({ id: `p-${p.id}`, date: p.createdAt, motif: `💰 Perdiem${p.note ? ` · ${p.note}` : ""}`, montant: p.montant, status: p.status })),
  ].sort((a, b) => (b.date || "").localeCompare(a.date || ""));

  const monthLabel = useMemo(() => {
    const [y, m] = month.split("-").map(Number);
    return new Date(y, m - 1, 1).toLocaleDateString("fr-FR", { month: "long", year: "numeric" });
  }, [month]);

  return (
    <div className="view active">
      <div className="chart-card">
        <div className="ctitle">MON ARGENT — {monthLabel.toUpperCase()}</div>
        <div className="field">
          <label>Choisir un mois</label>
          <input
            type="month"
            value={month}
            onChange={(e) => setMonth(e.target.value)}
            style={{ padding: "10px 12px", borderRadius: 9, border: "1px solid var(--line)", background: "var(--bg-card)", color: "var(--text)" }}
          />
        </div>
        <div className="stats" style={{ marginTop: 14 }}>
          <div className="stat ok"><div className="n">{fmtFCFA(total)}</div><div className="l">Total du mois</div></div>
          <div className="stat attention"><div className="n">{fmtFCFA(fuelTotal)}</div><div className="l">Carburant ({myFuel.length})</div></div>
          <div className="stat expire"><div className="n">{fmtFCFA(perdiemTotal)}</div><div className="l">Perdiem ({myPerdiem.length})</div></div>
        </div>
      </div>

      <div className="chart-card">
        <div className="ctitle">DÉTAIL DU MOIS ({combined.length})</div>
        {combined.length === 0 && <div className="empty">Rien reçu ce mois-ci.</div>}
        {combined.map((item) => (
          <div key={item.id} className="rah-item">
            <span className="rah-date">{item.date ? new Date(item.date).toLocaleDateString("fr-FR") : ""}</span>
            <span>{item.motif}</span>
            <span className={`badge ${item.status === "paye" ? "OK" : "ATTENTION"}`}>
              {fmtFCFA(item.montant)} · {item.status === "paye" ? "Versé" : "En attente"}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function WhatsAppIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor">
      <path d="M12.04 2C6.58 2 2.13 6.45 2.13 11.91c0 1.75.46 3.39 1.26 4.81L2 22l5.42-1.36a9.87 9.87 0 0 0 4.62 1.15h.01c5.46 0 9.9-4.45 9.9-9.91C21.96 6.45 17.5 2 12.04 2Zm0 18.13c-1.5 0-2.93-.4-4.17-1.16l-.3-.18-3.22.81.86-3.13-.2-.32a8.16 8.16 0 0 1-1.25-4.35c0-4.53 3.69-8.22 8.24-8.22 4.53 0 8.22 3.69 8.22 8.22 0 4.54-3.69 8.33-8.18 8.33Zm4.52-6.16c-.25-.12-1.47-.72-1.7-.81-.23-.08-.39-.12-.56.13-.17.25-.64.81-.78.97-.14.17-.29.19-.53.06-.25-.12-1.05-.39-2-1.23-.74-.66-1.24-1.47-1.38-1.72-.15-.25-.02-.38.11-.51.11-.11.25-.29.37-.43.12-.15.16-.25.24-.42.08-.17.04-.31-.02-.44-.06-.12-.56-1.35-.77-1.85-.2-.48-.41-.42-.56-.43h-.48c-.17 0-.44.06-.67.31-.23.25-.87.85-.87 2.08s.9 2.42 1.02 2.58c.13.17 1.77 2.7 4.29 3.79.6.26 1.07.42 1.43.53.6.19 1.15.16 1.58.1.48-.07 1.47-.6 1.68-1.18.21-.58.21-1.08.15-1.18-.06-.1-.23-.16-.48-.28Z" />
    </svg>
  );
}

function DatePickerInput({ id, value, onChange }) {
  const ref = React.useRef(null);
  const openPicker = () => {
    if (ref.current && typeof ref.current.showPicker === "function") {
      try {
        ref.current.showPicker();
      } catch (e) {}
    }
  };
  const blockDigits = (e) => {
    // Only block actual digit typing, so Tab/Backspace/Delete/Arrow/Enter/Escape
    // still work and the native calendar (click or Alt+Down) still opens.
    if (/^[0-9]$/.test(e.key)) e.preventDefault();
  };
  return (
    <input
      ref={ref}
      id={id}
      type="date"
      style={{ cursor: "pointer" }}
      value={value || ""}
      onClick={openPicker}
      onFocus={openPicker}
      onKeyDown={blockDigits}
      onPaste={(e) => e.preventDefault()}
      onChange={onChange}
    />
  );
}

// -------------------- Login screen --------------------

function LoginScreen({ clients, users, complaints, onAdminLogin, onTechLogin, onClientLogin }) {
  const [selected, setSelected] = useState(null); // 'admin' | 'technicien' | 'client'
  const [value, setValue] = useState("");
  const [showLoginCode, setShowLoginCode] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [failedAttempts, setFailedAttempts] = useState(0);
  const [lockedUntil, setLockedUntil] = useState(null);
  const [now, setNow] = useState(Date.now());

  const newComplaintsCount = complaints ? complaints.filter((c) => c.status === "nouveau").length : 0;

  useEffect(() => {
    if (!lockedUntil) return;
    const t = setInterval(() => {
      const maintenant = Date.now();
      setNow(maintenant);
      // Une fois le verrou expiré, on l'efface : sans ça, l'intervalle tournait
      // indéfiniment (re-render toutes les 500 ms) jusqu'au démontage.
      if (maintenant >= lockedUntil) setLockedUntil(null);
    }, 500);
    return () => clearInterval(t);
  }, [lockedUntil]);

  const isLocked = lockedUntil && now < lockedUntil;
  const lockSecondsLeft = isLocked ? Math.ceil((lockedUntil - now) / 1000) : 0;

  const pick = (role) => {
    setSelected(role);
    setError("");
    setValue("");
  };

  const registerFailure = (msg) => {
    const attempts = failedAttempts + 1;
    setFailedAttempts(attempts);
    if (attempts >= 5) {
      setLockedUntil(Date.now() + 60000);
      setFailedAttempts(0);
      setError("Trop de tentatives. Réessaie dans 60 secondes.");
    } else {
      setError(msg || `Code incorrect (${attempts}/5 tentatives).`);
    }
  };

  const submit = async () => {
    if (isLocked || busy) return;
    const v = value.trim();
    if (!v) return;

    // Mode connecté : le code est vérifié par le serveur (/api/login), qui
    // délivre le jeton de session. Les PIN ne sont jamais comparés ici.
    if (SUPABASE_CONFIGURED) {
      setBusy(true);
      setError("");
      try {
        const data = await apiLogin(selected, v);
        if (data) {
          setFailedAttempts(0);
          if (selected === "admin") onAdminLogin(rowToUser(data.user));
          else if (selected === "technicien") onTechLogin(rowToUser(data.user));
          else onClientLogin(rowToClient(data.client));
        } else if (selected === "client") {
          registerFailure("Code introuvable. Vérifie auprès de APESPOT WI-FI.");
        } else {
          registerFailure();
        }
      } catch (e) {
        console.error(e);
        // Message explicite du serveur s'il y en a un (ex. « Trop de tentatives.
        // Réessaie dans X min. »), sinon message réseau générique.
        const msg = e && e.message ? String(e.message) : "";
        setError(/tentative|trop|réessa|incorrect|invalide/i.test(msg)
          ? msg
          : "Connexion impossible — vérifie ta connexion internet.");
      } finally {
        setBusy(false);
      }
      return;
    }

    // Mode démo local : vérification sur les données de démonstration.
    if (selected === "admin" || selected === "technicien") {
      const match = users.find((u) => u.role === selected && u.pin === v);
      if (match) {
        setFailedAttempts(0);
        if (selected === "admin") onAdminLogin(match);
        else onTechLogin(match);
      } else {
        registerFailure();
      }
    } else if (selected === "client") {
      const match = clients.find((c) => (c.accessCode || "").trim().toUpperCase() === v.toUpperCase());
      if (match) onClientLogin(match);
      else setError("Code introuvable. Vérifie auprès de APESPOT WI-FI.");
    }
  };

  return (
    <div className="wifi-app login-screen">
      <style>{CSS}</style>
      <div className="login-card">
        <div className="brand-mark brand-mark-logo" style={{ margin: "0 auto 18px", height: 88 }}>
          <img src={LOGO_DATA_URI} alt="Apé Spot WiFi" />
        </div>
        <h1 style={{ textAlign: "center", marginBottom: 4, fontSize: 22, fontWeight: 700, color: "#FFE9A8", letterSpacing: ".2px" }}>APESPOT WI-FI</h1>
        <div className="sub" style={{ textAlign: "center", marginBottom: 6 }}>
          {selected === "admin" ? "Espace Admin" : selected === "technicien" ? "Espace Technicien" : selected === "client" ? "Espace Client" : "Choisis ton espace"}
        </div>
        <div style={{ textAlign: "center", marginBottom: 26 }}>
          <span className="app-version-badge">V11.9</span>
        </div>

        {!selected && (
          <div className="login-roles">
            <button className="login-role-btn role-admin" onClick={() => pick("admin")}>
              <div className="lr-title">
                Admin
                {newComplaintsCount > 0 && <span className="tab-badge" style={{ marginLeft: 8 }}>{newComplaintsCount}</span>}
              </div>
              <div className="lr-sub">Gestion complète</div>
            </button>
            <button className="login-role-btn role-technicien" onClick={() => pick("technicien")}>
              <div className="lr-title">Technicien</div>
              <div className="lr-sub">Messages & clients</div>
            </button>
            <button className="login-role-btn role-client" onClick={() => pick("client")}>
              <div className="lr-title">Client</div>
              <div className="lr-sub">Mon espace</div>
            </button>
          </div>
        )}

        {selected && (
          <div className="login-form">
            <label>{selected === "client" ? "Ton code d'accès" : `Code d'accès ${selected === "admin" ? "Admin" : "Technicien"}`}</label>
            <div style={{ position: "relative" }}>
              <input
                autoFocus
                name="apespot-acces"
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                style={{ width: "100%", boxSizing: "border-box", letterSpacing: 3, textAlign: "center", fontFamily: "var(--mono)", fontWeight: 700, fontSize: 18, textTransform: "uppercase", ...(selected !== "client" ? { paddingLeft: 46, paddingRight: 46 } : {}) }}
                type={selected === "client" || showLoginCode ? "text" : "password"}
                value={value}
                onChange={(e) => setValue(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && submit()}
                disabled={isLocked}
              />
              {selected !== "client" && (
                <button
                  type="button"
                  onClick={() => setShowLoginCode((v) => !v)}
                  aria-label={showLoginCode ? "Masquer le code" : "Afficher le code"}
                  style={{ position: "absolute", right: 6, top: "50%", transform: "translateY(-50%)", background: "transparent", border: "none", cursor: "pointer", fontSize: 18, lineHeight: 1, padding: 6 }}
                >
                  {showLoginCode ? "🙈" : "👁"}
                </button>
              )}
            </div>
            {isLocked && <div className="login-error">Trop de tentatives. Réessaie dans {lockSecondsLeft}s.</div>}
            {!isLocked && error && <div className="login-error">{error}</div>}
            <div className="modal-actions" style={{ marginTop: 18 }}>
              <button className="btn-cancel" onClick={() => setSelected(null)}>Retour</button>
              <button className="btn-save" onClick={submit} disabled={isLocked || busy}>{busy ? "Connexion…" : "Entrer"}</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// -------------------- Dialogues de position (règle unique, partagée) --------------------
// Un SEUL composant gère l'enregistrement de la position dans toute l'application
// (admin comme technicien) : la confirmation « Es-tu chez le client ? » puis, si
// l'utilisateur n'est pas sur place, le rappel « Merci ». Toute vue qui permet
// d'enregistrer une position DOIT afficher ce composant, sinon le clic ne
// déclenche rien (le dialogue n'existe pas dans son écran).
// Textes des deux contextes d'enregistrement de position. Une même règle,
// deux libellés : le client (sur place chez lui) et la base principale (le local).
const POS_CONTEXTE_CLIENT = {
  hint: "Pour enregistrer sa localisation, rapproche-toi de son routeur, là où le problème se pose. Sinon, attends d'être à proximité de l'installation du client avant de l'enregistrer.",
  question: "Es-tu chez le client ?",
  thanks: "Pense à enregistrer sa position dès ton arrivée chez le client.",
};
const POS_CONTEXTE_BASE = {
  hint: "La position du local sert de point de départ pour calculer les distances et le carburant. Enregistre-la uniquement quand tu es physiquement à la base principale.",
  question: "Es-tu à la base principale ?",
  thanks: "Attends d'être à la base principale avant d'enregistrer sa position.",
};

// posConfirm : { run, hint, question, thanks } | null   → dialogue de confirmation
// posThanks  : string | null                            → rappel « reviens plus tard »
function PositionDialogs({ posConfirm, setPosConfirm, posThanks, setPosThanks }) {
  return (
    <>
      {posConfirm && (
        <div className="overlay show" style={{ zIndex: 60 }} onClick={(e) => e.target.classList.contains("overlay") && setPosConfirm(null)}>
          <div className="modal">
            <h2 style={{ color: "#FFFFFF", fontWeight: 700 }}>Confirme la position</h2>
            <div style={{ fontSize: 13, color: "var(--text-dim)", lineHeight: 1.6, marginBottom: 14 }}>
              {posConfirm.hint}
            </div>
            <div style={{ fontSize: 14, color: "#FFFFFF", fontWeight: 700, marginBottom: 18 }}>
              {posConfirm.question}
            </div>
            <div className="modal-actions">
              <button
                className="btn-cancel"
                onClick={() => {
                  const thanks = posConfirm.thanks;
                  setPosConfirm(null);
                  if (thanks) setPosThanks(thanks);
                }}
              >
                Non
              </button>
              <button
                className="btn-save"
                onClick={() => {
                  const run = posConfirm.run;
                  setPosConfirm(null);
                  if (run) run();
                }}
              >
                Oui
              </button>
            </div>
          </div>
        </div>
      )}
      {posThanks && (
        <div className="overlay show" style={{ zIndex: 60 }} onClick={(e) => e.target.classList.contains("overlay") && setPosThanks(null)}>
          <div className="modal">
            <h2 style={{ color: "#FFFFFF", fontWeight: 700 }}>Merci</h2>
            <div style={{ fontSize: 13, color: "var(--text-dim)", lineHeight: 1.6, marginBottom: 18 }}>
              {posThanks}
            </div>
            <div className="modal-actions">
              <button className="btn-save" style={{ width: "100%" }} onClick={() => setPosThanks(null)}>OK</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

// -------------------- Technicien view --------------------

function TechnicienView({ clients, enrichedClients, messages, complaints, ticketRequests, officeLocation, fuelExpenses, fuelRatePerKm, perdiemExpenses, busyFuelId, onSendMessage, onUpdateComplaintStatus, onUploadTicketFile, onMarkTicketSent, onLogFuelExpense, onRequestApproval, onCaptureStartPosition, onSetClientLocation, onSaveTechnicienComment, onCaptureClientLocation, onMarkStaffRead, onShowToast, busyUploadId, onLogout, authUser, sessionWarningSeconds, onStayConnected, clientModal, setClientModal, openAddClient, closeClientModal, saveClientModal, busySaveClient, newComplaintModal, setNewComplaintModal, saveNewComplaint, toast, posConfirm, setPosConfirm, posThanks, setPosThanks }) {
  const [tab, setTab] = useState(() => localStorage.getItem("apespot-tech-tab") || "complaints");
  const tabsRef = useRef(null);
  useEffect(() => {
    ecrireStockageLocal("apespot-tech-tab", tab);
  }, [tab]);
  useEffect(() => {
    // À la reconnexion, l'onglet mémorisé peut être hors écran à droite. On
    // centre la barre sur l'onglet actif. On RÉESSAIE brièvement car, pendant
    // l'écran de chargement, la barre n'est pas encore dans le DOM (sans ce
    // rappel, le contenu s'affichait mais aucun onglet ne paraissait choisi).
    let essais = 0, raf = 0, to = 0;
    const placer = () => {
      const bar = tabsRef.current;
      const actif = bar && bar.querySelector(".tab.active");
      if (!bar || !actif) {
        if (essais++ < 20) to = setTimeout(placer, 100);
        return;
      }
      const br = bar.getBoundingClientRect();
      const ar = actif.getBoundingClientRect();
      bar.scrollBy({ left: (ar.left - br.left) - (br.width - ar.width) / 2, behavior: "auto" });
    };
    raf = requestAnimationFrame(placer);
    return () => { cancelAnimationFrame(raf); clearTimeout(to); };
  }, [tab]);

  const [activeThreadClient, setActiveThreadClient] = useState(null);
  const [replyText, setReplyText] = useState("");
  const [clientFilter, setClientFilter] = useState("ALL");
  const [techClientPageSize, setTechClientPageSize] = useState(40);
  const [locClient, setLocClient] = useState(null); // client dont on montre l'action position rapide
  useEffect(() => {
    setTechClientPageSize(40);
  }, [clientFilter]);
  const [complaintFilter, setComplaintFilter] = useState("ALL");
  const [complaintPageSize, setComplaintPageSize] = useState(20);
  useEffect(() => {
    setComplaintPageSize(20);
  }, [complaintFilter]);

  const complaintsSorted = [...complaints].sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
  const newComplaintsCount = complaints.filter((c) => c.status === "nouveau").length;

  // Tournée suggérée : réclamations non résolues avec position GPS, triées du plus proche
  // au plus loin du local. Le retour au point A est toujours compté par défaut, même si le
  // technicien ne revient pas physiquement au local à la fin de sa tournée.
  const tourStops = useMemo(() => {
    if (!officeLocation) return [];
    return complaints
      .filter((c) => c.status !== "resolu" && c.latitude != null && c.longitude != null && c.approvalStatus === "approved")
      .map((c) => ({ ...c, distFromOffice: haversineKm(officeLocation.lat, officeLocation.lng, c.latitude, c.longitude) }))
      .sort((a, b) => a.distFromOffice - b.distFromOffice);
  }, [complaints, officeLocation]);

  const tourTotalKm = useMemo(() => {
    if (!officeLocation || tourStops.length === 0) return 0;
    let total = 0;
    let prev = officeLocation;
    tourStops.forEach((c) => {
      total += haversineKm(prev.lat, prev.lng, c.latitude, c.longitude);
      prev = { lat: c.latitude, lng: c.longitude };
    });
    total += haversineKm(prev.lat, prev.lng, officeLocation.lat, officeLocation.lng); // retour au point A par défaut
    return total;
  }, [tourStops, officeLocation]);

  const threads = useMemo(() => {
    const map = {};
    messages.forEach((m) => {
      const key = m.clientNom || "Inconnu";
      if (!map[key]) map[key] = [];
      map[key].push(m);
    });
    return Object.entries(map)
      .map(([nom, msgs]) => {
        const sorted = [...msgs].sort((a, b) => (a.createdAt || "").localeCompare(b.createdAt || ""));
        return { nom, msgs: sorted, last: sorted[sorted.length - 1] };
      })
      .sort((a, b) => (b.last?.createdAt || "").localeCompare(a.last?.createdAt || ""));
  }, [messages]);

  const unansweredThreadsCount = useMemo(() => {
    const nomsWithUnread = new Set(messages.filter((m) => m.sender === "client" && !m.read).map((m) => m.clientNom));
    return nomsWithUnread.size;
  }, [messages]);
  const pendingTicketRequests = (ticketRequests || []).filter((r) => r.status === "pending");

  const activeThread = threads.find((t) => t.nom === activeThreadClient);

  const [busyReply, setBusyReply] = useState(false);
  const sendReply = async () => {
    if (busyReply || !replyText.trim() || !activeThreadClient) return;
    const client = clients.find((c) => c.nom === activeThreadClient);
    setBusyReply(true);
    try {
      // On attend l'envoi et on ne vide le champ qu'ensuite : maintenir Entrée
      // ou double-cliquer n'envoie plus le même message plusieurs fois.
      await onSendMessage(client?.id, activeThreadClient, "company", replyText.trim());
      setReplyText("");
    } finally {
      setBusyReply(false);
    }
  };

  const [tourLogged, setTourLogged] = useState(false);
  const [complaintReplyDrafts, setComplaintReplyDrafts] = useState({});
  const [technicienCommentDrafts, setTechnicienCommentDrafts] = useState({});
  const [savedCommentId, setSavedCommentId] = useState(null);
  const saveCommentAndConfirm = async (c, newText) => {
    if (!newText.trim()) return;
    const combined = c.technicienComment ? `${c.technicienComment}\n${newText.trim()}` : newText.trim();
    const ok = await onSaveTechnicienComment(c, combined);
    if (ok) {
      setTechnicienCommentDrafts((d) => ({ ...d, [c.id]: "" }));
      setSavedCommentId(c.id);
      setTimeout(() => setSavedCommentId((id) => (id === c.id ? null : id)), 2500);
    }
  };
  const [newMsgClientNom, setNewMsgClientNom] = useState("");
  const startNewConversation = () => {
    const nom = newMsgClientNom.trim();
    if (!nom) return;
    const match = clients.find((c) => c.nom.trim().toLowerCase() === nom.toLowerCase());
    setActiveThreadClient(match ? match.nom : nom);
    setNewMsgClientNom("");
  };
  const [busyComplaintReplyId, setBusyComplaintReplyId] = useState(null);
  const replyToComplaint = async (complaint) => {
    const text = (complaintReplyDrafts[complaint.id] || "").trim();
    if (!text || busyComplaintReplyId === complaint.id) return;
    setBusyComplaintReplyId(complaint.id);
    const client = clients.find((c) => c.nom === complaint.clientNom);
    await onSendMessage(client?.id || complaint.clientId, complaint.clientNom, "company", text);
    setComplaintReplyDrafts((d) => ({ ...d, [complaint.id]: "" }));
    setBusyComplaintReplyId(null);
  };
  const logTour = () => {
    if (tourStops.length === 0) return;
    const clientNoms = tourStops.map((c) => c.clientNom).join(", ");
    onLogFuelExpense({ id: null, clientNom: clientNoms, latitude: null, longitude: null, _tourDistanceKm: tourTotalKm }, authUser?.nom || "Technicien", authUser?.id);
    setTourLogged(true);
    setTimeout(() => setTourLogged(false), 2500);
  };

  return (
    <div className="wifi-app">
      <style>{CSS}</style>
      {toast && <div className="toast show">{toast}</div>}
      <header>
        <div className="brand">
          <div className="brand-mark brand-mark-logo"><img src={LOGO_DATA_URI} alt="Apé Spot WiFi" /></div>
          <div><h1>APESPOT WI-FI</h1><div className="sub">Espace Technicien{authUser?.nom ? ` · ${authUser.nom}` : ""}</div></div>
          <button className="logout-link reminder-btn-mobile" onClick={async () => { const r = await subscribeToDailyReminder(authUser); onShowToast(r.message); }}>🔔</button>
        </div>
        <div style={{ display: "flex", gap: 14, alignItems: "center" }}>
          <button className="logout-link reminder-btn-desktop" onClick={async () => { const r = await subscribeToDailyReminder(authUser); onShowToast(r.message); }}>🔔 Rappels</button>
          <button className="logout-link" onClick={onLogout}>Déconnexion</button>
        </div>
      </header>

      {sessionWarningSeconds > 0 && (
        <div className="session-warning">
          ⏳ Déconnexion dans {sessionWarningSeconds}s pour inactivité
          <button className="btn-add" onClick={onStayConnected}>Rester connecté</button>
        </div>
      )}

      <div className="tabs" ref={tabsRef}>
        <button className={`tab ${tab === "complaints" ? "active" : ""}`} onClick={() => setTab("complaints")}>
          Réclamations{newComplaintsCount > 0 && <span className="tab-badge">{newComplaintsCount}</span>}
        </button>
        <button className={`tab ${tab === "messages" ? "active" : ""}`} onClick={() => { setTab("messages"); setActiveThreadClient(null); }}>
          Messages{unansweredThreadsCount > 0 && <span className="tab-badge">{unansweredThreadsCount}</span>}
        </button>
        <button className={`tab ${tab === "tickets" ? "active" : ""}`} onClick={() => setTab("tickets")}>
          Tickets{pendingTicketRequests.length > 0 && <span className="tab-badge">{pendingTicketRequests.length}</span>}
        </button>
        <button className={`tab ${tab === "clients" ? "active" : ""}`} onClick={() => setTab("clients")}>Clients</button>
        <button className={`tab ${tab === "money" ? "active" : ""}`} onClick={() => setTab("money")}>Mon argent</button>
      </div>

      {tab === "complaints" && (
        <div className="view active">
          <button className="btn-add" style={{ marginBottom: 14 }} onClick={() => setNewComplaintModal({ clientNom: "", reason: "", dateDebut: "", description: "" })}>
            + Nouvelle réclamation
          </button>
          {tourStops.length > 1 && (
            <div className="chart-card" style={{ borderColor: "var(--cyan)" }}>
              <div className="ctitle" style={{ color: "var(--cyan)" }}>🗺️ MA TOURNÉE (DU PLUS PROCHE AU PLUS LOIN)</div>
              <div style={{ fontSize: 11, color: "var(--text-faint)", marginBottom: 8 }}>
                Uniquement les interventions déjà approuvées par un administrateur.
              </div>
              {tourStops.map((c, i) => (
                <div key={c.id} className="rah-item">
                  <span className="rah-date">{i + 1}.</span>
                  <span>{c.clientNom}</span>
                  <span style={{ color: "var(--text-faint)", fontSize: 11.5 }}>{c.distFromOffice.toFixed(1)} km du local</span>
                </div>
              ))}
              <div style={{ fontSize: 12, color: "var(--text-dim)", margin: "10px 0" }}>
                Distance totale estimée (avec retour au local à la fin) : <strong style={{ color: "var(--cyan)" }}>{tourTotalKm.toFixed(1)} km</strong> · {fmtFCFA(Math.round(tourTotalKm * fuelRatePerKm))}
              </div>
              <button className="btn-add" style={{ width: "100%", justifyContent: "center" }} disabled={busyFuelId === "tour"} onClick={logTour}>
                {busyFuelId === "tour" ? "Enregistrement..." : tourLogged ? "Tournée enregistrée ✓" : "Enregistrer la tournée"}
              </button>
            </div>
          )}

          <div className="chips" style={{ marginBottom: 14 }}>
            {["ALL", "nouveau", "en_cours", "resolu", "archived"].map((f) => (
              <button key={f} className={`chip ${complaintFilter === f ? "active" : ""}`} onClick={() => setComplaintFilter(f)}>
                {f === "ALL" ? "Toutes" : f === "nouveau" ? "Nouveau" : f === "en_cours" ? "En cours" : f === "resolu" ? "Résolu" : "Archivées"}
              </button>
            ))}
          </div>
          {complaintsSorted.filter((c) => matchesComplaintFilter(c, complaintFilter)).length === 0 && (
            <div className="empty">Aucune réclamation dans cette catégorie.</div>
          )}
          {complaintsSorted.filter((c) => matchesComplaintFilter(c, complaintFilter)).slice(0, complaintPageSize).map((c) => (
            <div className="complaint-card" key={c.id}>
              <div className="complaint-top">
                <div className="complaint-client">{c.clientNom}</div>
                <select
                  value={c.status}
                  disabled={c.status === "resolu"}
                  title={c.status === "resolu" ? "Réclamation résolue — statut verrouillé, contacte un administrateur si besoin" : ""}
                  onChange={(e) => onUpdateComplaintStatus(c.id, e.target.value)}
                  className={`status-select status-${c.status}`}
                >
                  <option value="nouveau">Nouveau</option>
                  <option value="en_cours">En cours</option>
                  <option value="resolu">Résolu</option>
                </select>
              </div>
              <div className="complaint-reason">{c.reason}</div>
              <div className="complaint-meta">
                {c.dateDebut && <span>Depuis le {fmtDate(c.dateDebut)}</span>}
                {c.localisation && <span> · {c.localisation}</span>}
              </div>

              {c.status !== "resolu" && (
                <div className="approval-row">
                  {c.approvalStatus === "approved" && <span className="approval-badge ok">✓ Accord admin obtenu</span>}
                  {c.approvalStatus === "requested" && <span className="approval-badge pending">⏳ En attente d'accord admin</span>}
                  {c.approvalStatus === "refused" && <span className="approval-badge refused">✗ Intervention refusée par l'admin</span>}
                  {(c.approvalStatus === "none" || !c.approvalStatus) && (
                    <button className="btn-add btn-report" style={{ padding: "5px 10px", fontSize: 11 }} onClick={() => onRequestApproval(c)}>
                      Demander l'accord pour intervenir
                    </button>
                  )}
                </div>
              )}

              {officeLocation && c.approvalStatus === "approved" && c.technicienStartLat == null && (
                <div className="fuel-estimate">
                  📍 Avant de partir, capture ta position de départ
                  <button className="btn-add" style={{ padding: "5px 10px", fontSize: 11 }} onClick={() => onCaptureStartPosition(c)}>
                    Démarrer l'intervention
                  </button>
                </div>
              )}

              {c.technicienStartLat != null && !c.latitude && (
                <div className="fuel-estimate">
                  📍 Position du client manquante
                  <button className="btn-add" style={{ padding: "5px 10px", fontSize: 11 }} onClick={() => onSetClientLocation(c)}>
                    Ajouter la position du client
                  </button>
                </div>
              )}
              {c.latitude && (
                <>
                  <a href={`https://www.google.com/maps?q=${c.latitude},${c.longitude}`} target="_blank" rel="noreferrer" className="gps-view-link complaint-map-link">
                    📍 Voir la position sur la carte
                  </a>
                  <button className="btn-cancel" style={{ padding: "5px 10px", fontSize: 11, marginLeft: 8 }} onClick={() => onSetClientLocation(c)}>Mettre à jour la position</button>
                  {officeLocation && c.approvalStatus === "approved" && (() => {
                    const origin = officeLocation;
                    const distanceKm = haversineKm(origin.lat, origin.lng, c.latitude, c.longitude) * 2;
                    const montant = Math.round(distanceKm * fuelRatePerKm);
                    const already = fuelExpenses.some((f) => f.complaintId === c.id);
                    return (
                      <div className="fuel-estimate">
                        🚗 {distanceKm.toFixed(1)} km (aller-retour, depuis le local) · {fmtFCFA(montant)}
                        {already ? (
                          <span className="fuel-logged">Déjà enregistré</span>
                        ) : (
                          <button className="btn-add" style={{ padding: "5px 10px", fontSize: 11 }} disabled={busyFuelId === c.id} onClick={() => onLogFuelExpense(c, authUser?.nom || "Technicien", authUser?.id)}>
                            {busyFuelId === c.id ? "Enregistrement..." : "Enregistrer le déplacement"}
                          </button>
                        )}
                      </div>
                    );
                  })()}
                  {officeLocation && c.approvalStatus !== "approved" && (
                    <div className="fuel-estimate fuel-locked">
                      🚗 Déplacement non payé sans l'accord d'un administrateur
                    </div>
                  )}
                </>
              )}
              {c.description && <div className="complaint-desc">{c.description}</div>}
              <div className="complaint-date">{c.createdAt ? new Date(c.createdAt).toLocaleString("fr-FR") : ""}</div>
              {c.status !== "nouveau" && (
                <div className="tech-comment-box">
                  <label>Commentaire / avis sur l'intervention</label>
                  {c.technicienComment && (
                    <div className="tech-comment-saved">
                      <span className="tech-comment-saved-label">Déjà enregistré :</span> {c.technicienComment}
                    </div>
                  )}
                  <textarea
                    rows={2}
                    placeholder={c.technicienComment ? "Ajouter une nouvelle note..." : "Ex: modem remplacé, câble abîmé réparé..."}
                    value={technicienCommentDrafts[c.id] ?? ""}
                    onChange={(e) => setTechnicienCommentDrafts((d) => ({ ...d, [c.id]: e.target.value }))}
                  />
                  <button
                    className="btn-add"
                    style={{ padding: "6px 12px", fontSize: 11.5 }}
                    disabled={!(technicienCommentDrafts[c.id] || "").trim()}
                    onClick={() => saveCommentAndConfirm(c, technicienCommentDrafts[c.id] || "")}
                  >
                    {savedCommentId === c.id ? "Enregistré ✓" : "Enregistrer le commentaire"}
                  </button>
                </div>
              )}
              <div className="complaint-reply-box">
                <input
                  placeholder="Répondre au client..."
                  value={complaintReplyDrafts[c.id] || ""}
                  onChange={(e) => setComplaintReplyDrafts((d) => ({ ...d, [c.id]: e.target.value }))}
                  onKeyDown={(e) => { if (e.key === "Enter") replyToComplaint(c); }}
                />
                <button
                  className="btn-add"
                  style={{ padding: "8px 14px", fontSize: 12 }}
                  disabled={busyComplaintReplyId === c.id || !(complaintReplyDrafts[c.id] || "").trim()}
                  onClick={() => replyToComplaint(c)}
                >
                  {busyComplaintReplyId === c.id ? "Envoi..." : "Répondre"}
                </button>
              </div>
            </div>
          ))}
          {complaintsSorted.filter((c) => matchesComplaintFilter(c, complaintFilter)).length > complaintPageSize && (
            <button className="btn-cancel" style={{ width: "100%", marginTop: 12 }} onClick={() => setComplaintPageSize((n) => n + 20)}>
              Charger plus ({complaintsSorted.filter((c) => matchesComplaintFilter(c, complaintFilter)).length - complaintPageSize} restants)
            </button>
          )}
        </div>
      )}

      {tab === "messages" && (
        <div className="view active">
          {!activeThreadClient ? (
            <>
              <div className="chart-card">
                <div className="ctitle">NOUVEAU MESSAGE</div>
                <div className="field">
                  <label>Client</label>
                  <input
                    list="techMsgClientsList"
                    placeholder="Tape ou choisis un client"
                    autoComplete="off"
                    value={newMsgClientNom}
                    onChange={(e) => setNewMsgClientNom(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Enter") startNewConversation(); }}
                  />
                  <datalist id="techMsgClientsList">
                    {clients.map((c) => <option key={c.id} value={c.nom} />)}
                  </datalist>
                </div>
                <button className="btn-add" disabled={!newMsgClientNom.trim()} onClick={startNewConversation}>
                  Démarrer la conversation
                </button>
              </div>

              {threads.length === 0 && <div className="empty">Aucun message pour l'instant.</div>}
              {threads.map((t) => (
                <div key={t.nom} className="thread-row" onClick={() => { setActiveThreadClient(t.nom); onMarkStaffRead(t.nom); }}>
                  <div className="thread-name">{t.nom}</div>
                  <div className="thread-preview">{t.last?.body}</div>
                </div>
              ))}
            </>
          ) : (
            <div className="thread-view">
              <button className="btn-cancel" onClick={() => setActiveThreadClient(null)} style={{ marginBottom: 12 }}>← Retour</button>
              <div className="thread-messages">
                {activeThread ? activeThread.msgs.map((m) => (
                  <div key={m.id} className={`msg-bubble ${m.sender === "company" ? "msg-out" : "msg-in"}`}>{m.body}</div>
                )) : <div className="empty">Aucun message avec {activeThreadClient} pour l'instant — écris le premier ci-dessous.</div>}
              </div>
              <div className="thread-input">
                <input placeholder="Répondre..." value={replyText} onChange={(e) => setReplyText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && sendReply()} disabled={busyReply} />
                <button className="btn-save" onClick={sendReply} disabled={busyReply}>{busyReply ? "..." : "Envoyer"}</button>
              </div>
            </div>
          )}
        </div>
      )}

      {tab === "tickets" && (
        <div className="view active">
          {(ticketRequests || []).length === 0 && <div className="empty">Aucune demande de tickets pour l'instant.</div>}
          {[...(ticketRequests || [])].sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || "")).map((r) => (
            <div className="complaint-card" key={r.id}>
              <div className="complaint-top">
                <div className="complaint-client">{r.clientNom}</div>
                <span className={`badge ${r.status === "pending" ? "ATTENTION" : (r.status === "ready" || r.status === "envoye_manuel") ? "OK" : r.status === "expired" ? "EXPIRE" : "NA"}`}>
                  {r.status === "pending" ? "En attente" : r.status === "ready" ? "Prêt" : r.status === "envoye_manuel" ? "Envoyé" : r.status === "expired" ? "Expiré" : "Livré"}
                </span>
              </div>
              {r.note && <div className="complaint-desc">{r.note}</div>}
              <div className="complaint-date">{r.createdAt ? new Date(r.createdAt).toLocaleString("fr-FR") : ""}</div>

              {r.status === "pending" && (
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 10 }}>
                  <label
                    className="btn-add"
                    style={{ display: "inline-flex", cursor: busyUploadId === r.id ? "wait" : "pointer", opacity: busyUploadId === r.id ? 0.6 : 1 }}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="#08201C" strokeWidth="2.4" strokeLinecap="round"><path d="M12 3v12M7 10l5-5 5 5" /><path d="M4 19h16" /></svg>
                    {busyUploadId === r.id ? "Envoi..." : "Joindre le PDF"}
                    <input
                      type="file"
                      accept="application/pdf"
                      disabled={busyUploadId === r.id}
                      style={{ display: "none" }}
                      onChange={(e) => {
                        const file = e.target.files[0];
                        if (file) onUploadTicketFile(r, file);
                        e.target.value = "";
                      }}
                    />
                  </label>
                  {onMarkTicketSent && (
                    <button className="btn-add btn-report" style={{ display: "inline-flex" }} disabled={busyUploadId === r.id} onClick={() => onMarkTicketSent(r)}>
                      ✓ Déjà envoyé
                    </button>
                  )}
                </div>
              )}
              {r.status === "envoye_manuel" && (
                <div style={{ fontSize: 12, color: "var(--green)", marginTop: 8 }}>✓ Marqué comme déjà envoyé (hors app, ex. WhatsApp).</div>
              )}
              {r.status === "ready" && (
                <div style={{ fontSize: 12, color: "var(--green)", marginTop: 8 }}>✓ {r.fileName} envoyé — en attente que le client le télécharge.</div>
              )}
              {r.status === "delivered" && (
                <div style={{ fontSize: 12, color: "var(--text-faint)", marginTop: 8 }}>Téléchargé par le client · fichier supprimé du stockage.</div>
              )}
              {r.status === "expired" && (
                <div style={{ fontSize: 12, color: "var(--red)", marginTop: 8 }}>Non téléchargé après 45 jours · fichier supprimé automatiquement.</div>
              )}
            </div>
          ))}
        </div>
      )}

      {tab === "clients" && (
        <div className="view active">
          <button className="btn-add" style={{ marginBottom: 14 }} onClick={openAddClient}>
            + Nouveau client
          </button>
          <div className="chips" style={{ marginBottom: 14 }}>
            {["ALL", "EXPIRE", "ATTENTION", "OK"].map((f) => (
              <button key={f} className={`chip ${clientFilter === f ? "active" : ""}`} onClick={() => setClientFilter(f)}>
                {f === "ALL" ? "Tous" : f === "EXPIRE" ? "Expiré" : f === "ATTENTION" ? "Attention" : "OK"}
              </button>
            ))}
          </div>
          <div className="client-list-scroll" style={{ maxHeight: "58vh" }}>
            {enrichedClients.filter((c) => clientFilter === "ALL" || c.statut === clientFilter).slice(0, techClientPageSize).map((c) => (
              <div className="client-row row-clickable" key={c.id} onClick={() => setLocClient(c)}>
                <div className="client-row-top">
                  <div className="client-row-left">
                    <SignalBars statut={c.statut} />
                    <span className="client-row-name" style={{ color: "#FFFFFF", fontWeight: 700, fontFamily: "'Baskerville Old Face', Georgia, serif" }}>{c.nom}</span>
                  </div>
                  {c.serveur && <span className="client-row-server">{c.serveur}</span>}
                  <Badge statut={c.statut} />
                </div>
                <div className="client-row-meta">
                  <span className="exp-date">{fmtDate(c.dateExp)}</span>
                  <span className="dot">·</span>
                  <span>{c.action}</span>
                </div>
              </div>
            ))}
            {enrichedClients.filter((c) => clientFilter === "ALL" || c.statut === clientFilter).length === 0 && (
              <div className="empty">Aucun client dans cette catégorie.</div>
            )}
            {enrichedClients.filter((c) => clientFilter === "ALL" || c.statut === clientFilter).length > techClientPageSize && (
              <button className="btn-cancel" style={{ width: "100%", marginTop: 12 }} onClick={() => setTechClientPageSize((n) => n + 40)}>
                Charger plus ({enrichedClients.filter((c) => clientFilter === "ALL" || c.statut === clientFilter).length - techClientPageSize} restants)
              </button>
            )}
          </div>
        </div>
      )}

      {tab === "money" && (
        <MonArgentView authUser={authUser} fuelExpenses={fuelExpenses} perdiemExpenses={perdiemExpenses} />
      )}

      {locClient && (
        <div className="overlay show" onClick={(e) => e.target.classList.contains("overlay") && setLocClient(null)}>
          <div className="modal">
            <h2 style={{ color: "#FFFFFF", fontWeight: 700 }}>{locClient.nom}</h2>
            {normalizePhone(locClient.telephone) ? (
              <a className="tech-call-btn" href={`tel:${normalizePhone(locClient.telephone)}`} title="Appeler le client">
                <span className="tech-call-ico">📞</span>
                <span className="tech-call-txt">Appeler</span>
                <span className="tech-call-num">{locClient.telephone}</span>
              </a>
            ) : (
              <div className="tech-call-none">Numéro non renseigné</div>
            )}
            <button
              className="row-action-btn"
              onClick={() => { onCaptureClientLocation(locClient); setLocClient(null); }}
            >
              📍 {locClient.latitude != null ? "Mettre à jour la position" : "Enregistrer la position du client"}
            </button>
            <button className="btn-cancel" style={{ width: "100%", marginTop: 14 }} onClick={() => setLocClient(null)}>Fermer</button>
          </div>
        </div>
      )}

      <ClientFormModal clientModal={clientModal} setClientModal={setClientModal} closeClientModal={closeClientModal} saveClientModal={saveClientModal} busySaveClient={busySaveClient} serveursExistants={[...new Set((clients || []).map((c) => (c.serveur || "").trim()).filter(Boolean))].sort()} />
      <NewComplaintModal newComplaintModal={newComplaintModal} setNewComplaintModal={setNewComplaintModal} clients={clients} saveNewComplaint={saveNewComplaint} />

      <PositionDialogs posConfirm={posConfirm} setPosConfirm={setPosConfirm} posThanks={posThanks} setPosThanks={setPosThanks} />

      <footer>Espace Technicien · ajout de client possible, modification réservée à l'Admin</footer>
    </div>
  );
}

// -------------------- Client view --------------------

function ClientView({ client, clients, payments, paymentRequests, complaints, messages, ticketRequests, ticketDurations, onSendMessage, onAddComplaint, onSubmitPaymentRequest, onSubmitTicketRequest, onEditTicketRequest, onDeleteTicketRequest, onDownloadTicket, onAddTicketDuration, onEditTicketDuration, onDeleteTicketDuration, onMarkMessagesRead, onSaveClientLocation, onLogout, sessionWarningSeconds, onStayConnected, toast }) {
  const [tab, setTab] = useState(() => localStorage.getItem(`apespot-client-tab-${client.id}`) || "home");
  const tabsRef = useRef(null);
  useEffect(() => {
    ecrireStockageLocal(`apespot-client-tab-${client.id}`, tab);
  }, [tab, client.id]);
  useEffect(() => {
    // À la reconnexion, l'onglet mémorisé peut être hors écran à droite. On
    // centre la barre sur l'onglet actif. On RÉESSAIE brièvement car, pendant
    // l'écran de chargement, la barre n'est pas encore dans le DOM (sans ce
    // rappel, le contenu s'affichait mais aucun onglet ne paraissait choisi).
    let essais = 0, raf = 0, to = 0;
    const placer = () => {
      const bar = tabsRef.current;
      const actif = bar && bar.querySelector(".tab.active");
      if (!bar || !actif) {
        if (essais++ < 20) to = setTimeout(placer, 100);
        return;
      }
      const br = bar.getBoundingClientRect();
      const ar = actif.getBoundingClientRect();
      bar.scrollBy({ left: (ar.left - br.left) - (br.width - ar.width) / 2, behavior: "auto" });
    };
    raf = requestAnimationFrame(placer);
    return () => { cancelAnimationFrame(raf); clearTimeout(to); };
  }, [tab]);

  const [complaintForm, setComplaintForm] = useState(() => {
    const defaut = { reason: "Connexion lente", dateDebut: "", localisation: "", description: "", latitude: client.latitude ?? null, longitude: client.longitude ?? null };
    const brut = lireStockageLocal(`apespot-complaint-draft-${client.id}`);
    if (brut) {
      try {
        const d = JSON.parse(brut);
        return { ...defaut, reason: d.reason || defaut.reason, dateDebut: d.dateDebut || "", localisation: d.localisation || "", description: d.description || "" };
      } catch { /* brouillon illisible : on ignore */ }
    }
    return defaut;
  });
  const [payForm, setPayForm] = useState({ montant: "", mode: "Flooz", note: "", codeSecret: "" });
  const [sentPayRequest, setSentPayRequest] = useState(false);
  const [payError, setPayError] = useState("");
  const [dialed, setDialed] = useState(false);
  const [msgText, setMsgText] = useState("");
  const [sentComplaint, setSentComplaint] = useState(false);
  const [locating, setLocating] = useState(false);
  const [locConfirmOpen, setLocConfirmOpen] = useState(false);
  const [showSecretCode, setShowSecretCode] = useState(false);
  const [locThanksOpen, setLocThanksOpen] = useState(false);
  const [locError, setLocError] = useState("");
  const [ticketQuantities, setTicketQuantities] = useState({});
  const [sentTicketLine, setSentTicketLine] = useState("");
  const [ticketError, setTicketError] = useState("");
  const [editingTicketId, setEditingTicketId] = useState(null);
  const [editingTicketNote, setEditingTicketNote] = useState("");
  const [busyTicketDuration, setBusyTicketDuration] = useState("");
  const [busyComplaint, setBusyComplaint] = useState(false);
  const [busyPayment, setBusyPayment] = useState(false);
  const [busyMsg, setBusyMsg] = useState(false);

  const pendingPaymentKey = `apespot-wifi-pending-payment-${client.id}`;

  // Un paiement composé (montant + mode) mais pas encore envoyé (référence manquante) survit
  // à une déconnexion/reconnexion — seul le code secret n'est jamais conservé.
  useEffect(() => {
    try {
      const raw = localStorage.getItem(pendingPaymentKey);
      if (raw) {
        const saved = JSON.parse(raw);
        if (saved && saved.dialed) {
          setPayForm({ montant: saved.montant || "", mode: saved.mode || "Flooz", note: saved.note || "", codeSecret: "" });
          setDialed(true);
        }
      }
    } catch (e) { /* ignore */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    try {
      if (dialed && needsMobileMoney(payForm.mode)) {
        localStorage.setItem(pendingPaymentKey, JSON.stringify({ montant: payForm.montant, mode: payForm.mode, note: payForm.note, dialed: true }));
      } else {
        localStorage.removeItem(pendingPaymentKey);
      }
    } catch (e) { /* ignore */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dialed, payForm.montant, payForm.mode, payForm.note]);

  // Brouillon de réclamation conservé localement : une déconnexion pour
  // inactivité (l'attente d'un SMS Mobile Money peut dépasser le délai) ne fait
  // plus perdre ce que le client avait commencé à écrire. Effacé à l'envoi
  // (le formulaire revient à son état par défaut → brouillon vidé).
  useEffect(() => {
    const cle = `apespot-complaint-draft-${client.id}`;
    const vide = complaintForm.reason === "Connexion lente" && !complaintForm.dateDebut && !complaintForm.localisation && !complaintForm.description;
    ecrireStockageLocal(cle, vide ? "" : JSON.stringify({
      reason: complaintForm.reason,
      dateDebut: complaintForm.dateDebut,
      localisation: complaintForm.localisation,
      description: complaintForm.description,
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [complaintForm.reason, complaintForm.dateDebut, complaintForm.localisation, complaintForm.description]);

  const freshClient = clients.find((c) => c.id === client.id) || client;
  const { statut, action } = computeStatus(freshClient.dateExp);

  const myPayments = payments
    .filter((p) => (p.clientNom || "").trim().toLowerCase() === freshClient.nom.trim().toLowerCase())
    .sort((a, b) => (b.date || "").localeCompare(a.date || ""));

  const myPaymentRequests = paymentRequests
    .filter((r) => (r.clientNom || "").trim().toLowerCase() === freshClient.nom.trim().toLowerCase())
    .sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));

  const myComplaints = (complaints || [])
    .filter((c) => (c.clientNom || "").trim().toLowerCase() === freshClient.nom.trim().toLowerCase())
    .sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));

  const myTicketRequests = (ticketRequests || [])
    .filter((r) => (r.clientNom || "").trim().toLowerCase() === freshClient.nom.trim().toLowerCase())
    .sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));

  const myMessages = messages
    .filter((m) => (m.clientNom || "").trim().toLowerCase() === freshClient.nom.trim().toLowerCase())
    .sort((a, b) => (a.createdAt || "").localeCompare(b.createdAt || ""));

  const unreadMessagesCount = myMessages.filter((m) => m.sender === "company" && !m.read).length;

  // Marque les messages comme lus dès qu'on est sur l'onglet Messages — couvre
  // le rechargement direct sur cet onglet ET l'arrivée d'un nouveau message
  // pendant qu'on y est déjà (avant, le badge « non lus » restait collé tant
  // qu'on ne rebasculait pas d'onglet).
  useEffect(() => {
    if (tab === "messages" && unreadMessagesCount > 0) {
      onMarkMessagesRead(freshClient.id, freshClient.nom);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, unreadMessagesCount, freshClient.id]);

  const requestTicketDuration = async (duree) => {
    setTicketError("");
    const qty = Number(ticketQuantities[duree]);
    if (!qty || qty <= 0) {
      setTicketError(`Indique une quantité pour ${duree}.`);
      return;
    }
    setBusyTicketDuration(duree);
    const ok = await onSubmitTicketRequest(freshClient.id, freshClient.nom, `${duree}: ${qty}`);
    setBusyTicketDuration("");
    if (ok) {
      setTicketQuantities({ ...ticketQuantities, [duree]: "" });
      setSentTicketLine(duree);
      setTimeout(() => setSentTicketLine((cur) => (cur === duree ? "" : cur)), 1800);
    }
  };

  const submitComplaint = async () => {
    if (!complaintForm.reason || busyComplaint) return;
    // Position facultative : le client peut la partager (utile), mais ce n'est
    // plus obligatoire. La référence fiable reste la capture du technicien sur
    // place — et un client sans GPS n'est plus bloqué pour signaler un problème.
    setBusyComplaint(true);
    const ok = await onAddComplaint({
      clientId: freshClient.id,
      clientNom: freshClient.nom,
      reason: complaintForm.reason,
      dateDebut: complaintForm.dateDebut || null,
      localisation: complaintForm.localisation,
      latitude: complaintForm.latitude,
      longitude: complaintForm.longitude,
      description: complaintForm.description,
    });
    setBusyComplaint(false);
    if (ok) {
      setSentComplaint(true);
      setComplaintForm({ reason: "Connexion lente", dateDebut: "", localisation: "", description: "", latitude: freshClient.latitude ?? null, longitude: freshClient.longitude ?? null });
      setLocError("");
      setTimeout(() => { setSentComplaint(false); setTab("home"); }, 2200);
    }
  };

  const composePayment = () => {
    if (busyPayment) return;
    setPayError("");
    if (!payForm.montant || Number(payForm.montant) <= 0) {
      setPayError("Indique un montant valide.");
      return;
    }
    if (!payForm.codeSecret.trim()) {
      setPayError("Le code secret Mobile Money est requis.");
      return;
    }
    const ussd = buildUssd(payForm.mode, payForm.montant, payForm.codeSecret);
    window.location.href = `tel:${ussd.replace("#", "%23")}`;
    setDialed(true);
  };

  const submitPayment = async () => {
    if (busyPayment) return;
    setPayError("");
    if (!payForm.montant || Number(payForm.montant) <= 0) {
      setPayError("Indique un montant valide.");
      return;
    }
    if (needsMobileMoney(payForm.mode) && !payForm.note.trim()) {
      setPayError("Ajoute la référence reçue par SMS après le paiement — elle est obligatoire pour Flooz et Mix by Yas.");
      return;
    }

    setBusyPayment(true);
    const ok = await onSubmitPaymentRequest(freshClient.id, freshClient.nom, Number(payForm.montant), payForm.mode, payForm.note);
    setBusyPayment(false);
    if (ok) {
      setSentPayRequest(true);
      setDialed(false);
      setPayForm({ montant: "", mode: "Flooz", note: "", codeSecret: "" });
      setTimeout(() => { setSentPayRequest(false); setTab("home"); }, 2200);
    }
  };

  // Codes USSD de paiement marchand — construits localement, jamais affichés ni envoyés à APESPOT WI-FI.
  const buildUssd = (mode, montant, codeSecret) => {
    if (mode === "Flooz") return `*155*1*1*99968488*99968488*${montant}*1*${codeSecret}#`;
    if (mode === "Mix by Yas") return `*145*1*1*${montant}*92285325*1*${codeSecret}#`;
    return "";
  };
  const needsMobileMoney = (mode) => mode === "Flooz" || mode === "Mix by Yas";

  const resetPaymentForm = () => {
    setPayForm({ montant: "", mode: "Flooz", note: "", codeSecret: "" });
    setDialed(false);
    setPayError("");
    setTab("home");
  };

  const captureLocation = () => {
    if (!navigator.geolocation) {
      setLocError("La géolocalisation n'est pas disponible sur cet appareil.");
      return;
    }
    setLocating(true);
    setLocError("");
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const { latitude, longitude } = pos.coords;
        setComplaintForm((f) => ({ ...f, latitude, longitude }));
        setLocating(false);
        onSaveClientLocation(freshClient.id, latitude, longitude);
      },
      (err) => {
        setLocating(false);
        setLocError(err.code === 1 ? "Autorisation refusée. Active la localisation pour ce site, ou décris l'endroit manuellement." : "Impossible de récupérer ta position. Réessaie ou décris l'endroit manuellement.");
      },
      { enableHighAccuracy: true, timeout: 10000 }
    );
  };

  const sendMsg = async () => {
    if (!msgText.trim() || busyMsg) return;
    setBusyMsg(true);
    await onSendMessage(freshClient.id, freshClient.nom, "client", msgText);
    setBusyMsg(false);
    setMsgText("");
  };

  return (
    <div className="wifi-app">
      <style>{CSS}</style>
      {toast && <div className="toast show">{toast}</div>}
      <header>
        <div className="brand">
          <div className="brand-mark brand-mark-logo"><img src={LOGO_DATA_URI} alt="Apé Spot WiFi" /></div>
          <div><h1>APESPOT WI-FI</h1><div className="sub">Bonjour {freshClient.nom}</div></div>
        </div>
        <button className="logout-link" onClick={onLogout}>Déconnexion</button>
      </header>

      {sessionWarningSeconds > 0 && (
        <div className="session-warning">
          ⏳ Déconnexion dans {sessionWarningSeconds}s pour inactivité
          <button className="btn-add" onClick={onStayConnected}>Rester connecté</button>
        </div>
      )}

      <div className="tabs" ref={tabsRef}>
        <button className={`tab ${tab === "home" ? "active" : ""}`} onClick={() => setTab("home")}>Mon compte</button>
        <button className={`tab ${tab === "messages" ? "active" : ""}`} onClick={() => { setTab("messages"); if (unreadMessagesCount > 0) onMarkMessagesRead(freshClient.id, freshClient.nom); }}>
          Message{unreadMessagesCount > 0 && <span className="tab-badge">{unreadMessagesCount}</span>}
        </button>
        <button className={`tab ${tab === "tickets" ? "active" : ""}`} onClick={() => setTab("tickets")}>
          Ticket{myTicketRequests.filter((r) => r.status === "ready").length > 0 && <span className="tab-badge">{myTicketRequests.filter((r) => r.status === "ready").length}</span>}
        </button>
      </div>

      {tab === "home" && (
        <div className="view active">
          <div className="chart-card">
            <div className="ctitle">MON ABONNEMENT</div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
              <div>
                <div style={{ fontWeight: 700, fontSize: 15 }}>{freshClient.offre || "—"}</div>
                <div style={{ fontSize: 12, color: "var(--text-dim)", marginTop: 4 }}>Expire le {fmtDate(freshClient.dateExp)}</div>
              </div>
              <Badge statut={statut} />
            </div>
            <div className="action-text">{action}</div>
          </div>

          <div className="button-row">
            <button className="btn-add" style={{ flex: 1, justifyContent: "center" }} onClick={() => setTab("payment")}>
              Effectuer un paiement
            </button>
            <button className="btn-add btn-report" style={{ flex: 1, justifyContent: "center" }} onClick={() => setTab("complaint")}>
              Faire une réclamation
            </button>
          </div>

          {dialed && needsMobileMoney(payForm.mode) && (
            <div className="call-reminder" style={{ cursor: "pointer" }} onClick={() => setTab("payment")}>
              📞 Tu as un paiement {payForm.mode} composé en attente de référence — appuie ici pour continuer.
            </div>
          )}

          {myPaymentRequests.length > 0 && (
            <div className="chart-card">
              <div className="ctitle">MES DEMANDES DE PAIEMENT</div>
              {myPaymentRequests.map((r) => (
                <div key={r.id}>
                  <div className="rah-item" style={{ borderBottom: r.status === "rejected" && r.rejectReason ? "none" : undefined }}>
                    <span className="rah-date">{r.createdAt ? new Date(r.createdAt).toLocaleDateString("fr-FR") : ""}</span>
                    <span className={`badge ${r.status === "pending" ? "ATTENTION" : r.status === "accepted" ? "OK" : "EXPIRE"}`}>
                      {r.status === "pending" ? "En attente" : r.status === "accepted" ? "Acceptée" : "Refusée"}
                    </span>
                    <span className="rah-amount">{fmtFCFA(r.montant)}</span>
                  </div>
                  {r.status === "rejected" && r.rejectReason && (
                    <div style={{ fontSize: 11.5, color: "var(--red)", padding: "0 0 8px", borderBottom: "1px solid var(--line)" }}>
                      Motif : {r.rejectReason}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          {myComplaints.length > 0 && (
            <div className="chart-card">
              <div className="ctitle">MES RÉCLAMATIONS</div>
              {myComplaints.map((c) => (
                <div key={c.id} className="rah-item">
                  <span className="rah-date">{c.createdAt ? new Date(c.createdAt).toLocaleDateString("fr-FR") : ""}</span>
                  <span>{c.reason}</span>
                  <span className={`badge ${c.status === "nouveau" ? "ATTENTION" : c.status === "en_cours" ? "ATTENTION" : "OK"}`}>
                    {c.status === "nouveau" ? "Nouveau" : c.status === "en_cours" ? "En cours" : "Résolu"}
                  </span>
                </div>
              ))}
            </div>
          )}

          <div className="chart-card">
            <div className="ctitle">HISTORIQUE DES PAIEMENTS</div>
            {myPayments.length === 0 && <div className="empty" style={{ padding: "20px 0" }}>Aucun paiement enregistré.</div>}
            {myPayments.map((p) => (
              <div key={p.id} className="rah-item">
                <span className="rah-date">{fmtDate(p.date)}</span>
                <span>{p.mode}</span>
                <span className="rah-amount">{fmtFCFA(p.montant)}</span>
                <button
                  className="btn-add"
                  style={{ padding: "5px 10px", fontSize: 10.5, flexShrink: 0 }}
                  onClick={async () => {
                    // Le reçu est GÉNÉRÉ à la demande à partir des données du
                    // paiement — rien n'est stocké sur le serveur.
                    try {
                      const blob = await generateReceiptPDF(p);
                      await deliverPdf(blob, receiptFileName(p), "Reçu APESPOT WI-FI");
                    } catch (err) {
                      console.error(err);
                    }
                  }}
                >
                  Reçu
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {tab === "payment" && (
        <div className="view active">
          <div className="chart-card">
            <div className="ctitle">EFFECTUER UN PAIEMENT</div>
            {sentPayRequest ? (
              <div style={{ textAlign: "center", padding: "20px 0", color: "var(--green)", fontWeight: 700 }}>
                Demande envoyée ✓ — en attente de validation par APESPOT WI-FI
              </div>
            ) : (
              <>
                <div className="field">
                  <label>Montant (FCFA)</label>
                  <input
                    type="number" min="0" step="1" placeholder="Ex: 10000"
                    value={payForm.montant}
                    onChange={(e) => { setPayForm({ ...payForm, montant: e.target.value }); setDialed(false); }}
                    disabled={dialed}
                  />
                </div>
                <div className="field">
                  <label>Mode de paiement</label>
                  <select value={payForm.mode} onChange={(e) => { setPayForm({ ...payForm, mode: e.target.value }); setDialed(false); setPayError(""); }} disabled={dialed}>
                    <option value="Mix by Yas">Mix by Yas</option>
                    <option value="Flooz">Flooz</option>
                  </select>
                </div>
                <div style={{ fontSize: 11.5, color: "var(--text-faint)", marginTop: -8, marginBottom: 4 }}>
                  Tu payes en Cash, par virement ou autrement ? Pas besoin de demande ici — APESPOT WI-FI t'enverra directement ton reçu après réception du paiement.
                </div>

                {needsMobileMoney(payForm.mode) && !dialed && (
                  <>
                    <div className="field">
                      <label>Code secret Mobile Money</label>
                      <div style={{ display: "flex", gap: 8 }}>
                        <input
                          type={showSecretCode ? "text" : "password"}
                          inputMode="numeric"
                          placeholder="Ton code secret"
                          value={payForm.codeSecret}
                          onChange={(e) => setPayForm({ ...payForm, codeSecret: e.target.value })}
                          style={{ flex: 1, minWidth: 0 }}
                        />
                        <button
                          type="button"
                          className="btn-cancel"
                          style={{ flex: "0 0 auto", padding: "0 14px" }}
                          onClick={() => setShowSecretCode((v) => !v)}
                        >
                          {showSecretCode ? "Masquer" : "Afficher"}
                        </button>
                      </div>
                      <div style={{ fontSize: 11, color: "var(--text-faint)", marginTop: 6 }}>
                        Ton code secret ne quitte jamais ton téléphone — il n'est ni enregistré ni envoyé à APESPOT WI-FI.
                      </div>
                    </div>
                    {payError && <div className="login-error" style={{ textAlign: "left", marginBottom: 10 }}>{payError}</div>}
                    <div className="modal-actions">
                      <button className="btn-cancel" onClick={resetPaymentForm}>Annuler</button>
                      <button className="btn-save" disabled={busyPayment} onClick={composePayment}>Composer le paiement</button>
                    </div>
                  </>
                )}

                {needsMobileMoney(payForm.mode) && dialed && (
                  <>
                    <div className="gps-captured" style={{ marginBottom: 10 }}>
                      <div className="gps-captured-info"><span className="gps-dot">●</span> Paiement composé sur ton téléphone</div>
                      <button type="button" className="btn-cancel" style={{ padding: "6px 12px", fontSize: 11.5 }} onClick={composePayment}>Recomposer</button>
                    </div>
                    <div className="call-reminder">
                      📞 Appuie maintenant sur le bouton d'appel <strong>vert</strong> de ton téléphone pour valider le paiement.
                    </div>
                    <div className="field">
                      <label>Référence de la transaction (reçue par SMS)</label>
                      <div style={{ display: "flex", gap: 8 }}>
                        <input
                          placeholder="Ex: FLZ2607131234"
                          value={payForm.note}
                          onChange={(e) => setPayForm({ ...payForm, note: e.target.value })}
                          style={{ flex: 1 }}
                        />
                        <button
                          type="button"
                          className="btn-cancel"
                          style={{ flex: "0 0 auto", padding: "0 14px" }}
                          onClick={async () => {
                            try {
                              const text = await navigator.clipboard.readText();
                              if (text) setPayForm((f) => ({ ...f, note: text.trim() }));
                              else setPayError("Le presse-papier est vide.");
                            } catch (e) {
                              setPayError("Impossible d'accéder au presse-papier. Colle la référence manuellement.");
                            }
                          }}
                        >
                          Coller
                        </button>
                      </div>
                      <div style={{ fontSize: 11, color: "var(--text-faint)", marginTop: 6 }}>
                        Copie le SMS reçu (appui long → Copier) puis clique "Coller" — ou recopie la référence toi-même.
                      </div>
                    </div>
                    {payError && <div className="login-error" style={{ textAlign: "left", marginBottom: 10 }}>{payError}</div>}
                    <div className="modal-actions">
                      <button className="btn-cancel" onClick={resetPaymentForm}>Annuler</button>
                      <button className="btn-save" disabled={busyPayment} onClick={submitPayment}>{busyPayment ? "Envoi..." : "Envoyer la demande"}</button>
                    </div>
                  </>
                )}

              </>
            )}
          </div>
        </div>
      )}

      {tab === "complaint" && (
        <div className="view active">
          <div className="chart-card">
            <div className="ctitle">RÉCLAMATION</div>
            {sentComplaint ? (
              <div style={{ textAlign: "center", padding: "20px 0", color: "var(--green)", fontWeight: 700 }}>Réclamation envoyée ✓</div>
            ) : (
              <>
                <div className="field">
                  <label>Raison</label>
                  <select value={complaintForm.reason} onChange={(e) => setComplaintForm({ ...complaintForm, reason: e.target.value })}>
                    <option>Connexion lente</option>
                    <option>Connexion absente</option>
                    <option>Coupures fréquentes</option>
                    <option>Problème de paiement</option>
                    <option>Autre</option>
                  </select>
                </div>
                <div className="field">
                  <label>Date de début du problème</label>
                  <DatePickerInput value={complaintForm.dateDebut} onChange={(e) => setComplaintForm({ ...complaintForm, dateDebut: e.target.value })} />
                </div>
                <div className="field">
                  <label>Ta position (facultatif)</label>
                  {complaintForm.latitude ? (
                    <div className="gps-captured">
                      <div className="gps-captured-info">
                        <span className="gps-dot">●</span> Position enregistrée
                        <a
                          href={`https://www.google.com/maps?q=${complaintForm.latitude},${complaintForm.longitude}`}
                          target="_blank"
                          rel="noreferrer"
                          className="gps-view-link"
                        >
                          Voir sur la carte
                        </a>
                      </div>
                      <button type="button" className="btn-cancel" style={{ padding: "6px 12px", fontSize: 11.5 }} onClick={() => setLocConfirmOpen(true)}>
                        Actualiser
                      </button>
                    </div>
                  ) : (
                    <button type="button" className="btn-add" style={{ width: "100%", justifyContent: "center" }} onClick={() => setLocConfirmOpen(true)} disabled={locating}>
                      {locating ? "Localisation en cours..." : "📍 Utiliser ma position GPS"}
                    </button>
                  )}
                  {locError && <div className="login-error" style={{ textAlign: "left", marginTop: 8 }}>{locError}</div>}
                </div>

                {locConfirmOpen && (
                  <div className="overlay show" style={{ zIndex: 60 }} onClick={(e) => e.target.classList.contains("overlay") && setLocConfirmOpen(false)}>
                    <div className="modal">
                      <h2 style={{ color: "var(--red)", fontWeight: 700 }}>Où êtes-vous ?</h2>
                      <div style={{ fontSize: 13, color: "var(--text-dim)", lineHeight: 1.6, marginBottom: 14 }}>
                        Pour enregistrer ta localisation, rapproche-toi de ton routeur, là où le problème se pose.
                        Sinon, attends d'être à proximité de ton installation avant de l'enregistrer.
                      </div>
                      <div style={{ fontSize: 14, color: "var(--red)", fontWeight: 700, marginBottom: 18 }}>
                        Es-tu chez toi, à côté de ton routeur ?
                      </div>
                      <div className="modal-actions">
                        <button
                          className="btn-cancel"
                          onClick={() => {
                            setLocConfirmOpen(false);
                            setLocThanksOpen(true);
                          }}
                        >
                          Non
                        </button>
                        <button
                          className="btn-save"
                          onClick={() => {
                            setLocConfirmOpen(false);
                            captureLocation();
                          }}
                        >
                          Oui
                        </button>
                      </div>
                    </div>
                  </div>
                )}
                {locThanksOpen && (
                  <div className="overlay show" style={{ zIndex: 60 }} onClick={(e) => e.target.classList.contains("overlay") && setLocThanksOpen(false)}>
                    <div className="modal">
                      <h2 style={{ color: "#FFFFFF", fontWeight: 700 }}>Merci</h2>
                      <div style={{ fontSize: 13, color: "var(--text-dim)", lineHeight: 1.6, marginBottom: 18 }}>
                        Rappelle-toi d'envoyer ta réclamation dès ton arrivée à proximité de ton WiFi.
                      </div>
                      <div className="modal-actions">
                        <button className="btn-save" style={{ width: "100%" }} onClick={() => setLocThanksOpen(false)}>OK</button>
                      </div>
                    </div>
                  </div>
                )}
                <div className="field">
                  <label>Repère / précisions (optionnel)</label>
                  <input placeholder="Ex: Bè Klikamé, près du marché" value={complaintForm.localisation} onChange={(e) => setComplaintForm({ ...complaintForm, localisation: e.target.value })} />
                </div>
                <div className="field">
                  <label>Description (optionnel)</label>
                  <textarea placeholder="Détails supplémentaires..." value={complaintForm.description} onChange={(e) => setComplaintForm({ ...complaintForm, description: e.target.value })} />
                </div>
                <div className="modal-actions">
                  <button className="btn-cancel" onClick={() => setTab("home")}>Annuler</button>
                  <button className="btn-save" disabled={busyComplaint} onClick={submitComplaint}>{busyComplaint ? "Envoi..." : "Envoyer"}</button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {tab === "tickets" && (
        <div className="view active">
          <div className="chart-card">
            <div className="ctitle">MES LIGNES DE TICKETS</div>
            {(ticketDurations || []).map((d) => (
              <div className="ticket-duration-row" key={d.id}>
                <input
                  defaultValue={d.label}
                  onBlur={(e) => { if (e.target.value.trim() !== d.label) onEditTicketDuration(d.id, e.target.value); }}
                  style={{ flex: 1, textAlign: "left" }}
                />
                <button className="icon-btn del" title="Supprimer" onClick={() => onDeleteTicketDuration(d.id)}>
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M3 6h18" /><path d="M8 6V4h8v2" /><path d="M19 6l-1 14H6L5 6" /></svg>
                </button>
              </div>
            ))}
            <div className="ticket-duration-row" style={{ borderBottom: "none" }}>
              <input
                id="clientNewDurationInput"
                placeholder="Ex: 50f, 1 semaine..."
                style={{ flex: 1, textAlign: "left" }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    onAddTicketDuration(e.target.value);
                    e.target.value = "";
                  }
                }}
              />
              <button
                className="btn-add"
                style={{ padding: "8px 14px", fontSize: 12.5 }}
                onClick={() => {
                  const input = document.getElementById("clientNewDurationInput");
                  onAddTicketDuration(input.value);
                  input.value = "";
                }}
              >
                Ajouter
              </button>
            </div>
          </div>

          <div className="chart-card">
            <div className="ctitle">DEMANDER DES TICKETS</div>
            <div style={{ fontSize: 11, color: "var(--text-faint)", marginBottom: 10 }}>
              Indique une quantité et clique "Demander" pour chaque durée voulue.
            </div>
            {(ticketDurations || []).length === 0 && <div className="empty" style={{ padding: "16px 0" }}>Aucune durée disponible pour l'instant.</div>}
            {(ticketDurations || []).map((d) => (
              <div className="ticket-duration-row" key={d.id}>
                <span className="ticket-duration-label">{d.label}</span>
                <input
                  type="number"
                  min="0"
                  step="1"
                  placeholder="0"
                  value={ticketQuantities[d.label] || ""}
                  onChange={(e) => setTicketQuantities({ ...ticketQuantities, [d.label]: e.target.value })}
                />
                <button
                  className="btn-add"
                  style={{ padding: "8px 14px", fontSize: 12.5, flexShrink: 0 }}
                  disabled={busyTicketDuration === d.label}
                  onClick={() => requestTicketDuration(d.label)}
                >
                  {busyTicketDuration === d.label ? "Envoi..." : sentTicketLine === d.label ? "Envoyé ✓" : "Demander"}
                </button>
              </div>
            ))}
            {ticketError && <div className="login-error" style={{ textAlign: "left", margin: "10px 0" }}>{ticketError}</div>}
          </div>

          <div className="chart-card">
            <div className="ctitle">MES DEMANDES</div>
            {myTicketRequests.length === 0 && <div className="empty" style={{ padding: "20px 0" }}>Aucune demande pour l'instant.</div>}
            {myTicketRequests.map((r) => (
              <div key={r.id} className="ticket-request-row">
                <div className="rah-item" style={{ borderBottom: "none", padding: "4px 0" }}>
                  <span className="rah-date">{r.createdAt ? new Date(r.createdAt).toLocaleDateString("fr-FR") : ""}</span>
                  {editingTicketId !== r.id && <span>{r.note || "—"}</span>}
                  {(r.status === "ready" || (r.status === "delivered" && r.filePath)) ? (
                    <button className="btn-add" style={{ padding: "6px 12px", fontSize: 11.5 }} onClick={() => onDownloadTicket(r)}>
                      {r.status === "ready" ? "Télécharger" : "Re-télécharger"}
                    </button>
                  ) : (
                    <span className={`badge ${r.status === "pending" ? "ATTENTION" : r.status === "expired" ? "EXPIRE" : "NA"}`}>
                      {r.status === "pending" ? "En attente" : r.status === "expired" ? "Expiré" : "Livré"}
                    </span>
                  )}
                </div>
                {r.status === "delivered" && r.filePath && r.readyAt && (
                  <div style={{ fontSize: 10.5, color: "var(--text-faint)", padding: "0 0 4px" }}>
                    ✓ Téléchargé · encore disponible {Math.max(0, Math.ceil(24 - (Date.now() - new Date(r.readyAt).getTime()) / 3600000))}h
                  </div>
                )}

                {r.status === "pending" && editingTicketId === r.id && (
                  <div style={{ display: "flex", gap: 8, marginTop: 6 }}>
                    <input
                      style={{ flex: 1 }}
                      value={editingTicketNote}
                      onChange={(e) => setEditingTicketNote(e.target.value)}
                      autoFocus
                    />
                    <button
                      className="btn-add"
                      style={{ padding: "6px 12px", fontSize: 11.5, flexShrink: 0 }}
                      onClick={async () => {
                        const ok = await onEditTicketRequest(r.id, editingTicketNote);
                        if (ok) setEditingTicketId(null);
                      }}
                    >
                      Enregistrer
                    </button>
                    <button className="btn-cancel" style={{ padding: "6px 12px", fontSize: 11.5, flexShrink: 0 }} onClick={() => setEditingTicketId(null)}>
                      Annuler
                    </button>
                  </div>
                )}

                {r.status === "pending" && editingTicketId !== r.id && (
                  <div style={{ display: "flex", gap: 14, marginTop: 4 }}>
                    <button
                      className="gps-view-link"
                      style={{ background: "none", border: "none", padding: 0, cursor: "pointer" }}
                      onClick={() => { setEditingTicketId(r.id); setEditingTicketNote(r.note || ""); }}
                    >
                      Modifier
                    </button>
                    <button
                      className="gps-view-link"
                      style={{ background: "none", border: "none", padding: 0, cursor: "pointer", color: "var(--red)" }}
                      onClick={() => onDeleteTicketRequest(r.id)}
                    >
                      Annuler la demande
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {tab === "messages" && (
        <div className="view active">
          <div className="thread-view">
            <div className="thread-messages">
              {myMessages.length === 0 && <div className="empty">Aucun message. Écris à APESPOT WI-FI ci-dessous.</div>}
              {myMessages.map((m) => (
                <div key={m.id} className={`msg-bubble ${m.sender === "client" ? "msg-out" : "msg-in"}`}>{m.body}</div>
              ))}
            </div>
            <div className="thread-input">
              <input placeholder="Écris un message..." value={msgText} onChange={(e) => setMsgText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && sendMsg()} />
              <button className="btn-save" disabled={busyMsg} onClick={sendMsg}>{busyMsg ? "Envoi..." : "Envoyer"}</button>
            </div>
          </div>
        </div>
      )}

      <footer>APESPOT WI-FI · votre espace client</footer>
    </div>
  );
}

// -------------------- Main component --------------------

// Liste des clients en PDF réel (jsPDF), selon le filtrage en cours. Multi-pages,
// en-tête de colonnes répété à chaque page.
async function generateClientsPDF(clients, filterLabel) {
  const { default: jsPDF } = await import("jspdf");
  const doc = new jsPDF({ unit: "mm", format: "a4" });
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const marginX = 12;
  const contentW = pageW - marginX * 2;
  const bottomLimit = pageH - 14;
  let y = 0;

  const INK = [14, 21, 32], MUTE = [92, 108, 126];
  const LINE = [226, 230, 235], ZEBRA = [244, 246, 248], HEAD = [240, 243, 246];
  const RED = [179, 38, 30], AMBER = [176, 120, 20], GREEN = [22, 120, 70];
  const statutColor = (s) => s === "EXPIRE" ? RED : s === "ATTENTION" ? AMBER : s === "OK" ? GREEN : MUTE;
  const statutTxt = (s) => s === "EXPIRE" ? "Expiré" : s === "ATTENTION" ? "À surveiller" : s === "OK" ? "À jour" : "—";

  const newPage = () => { doc.addPage(); y = 14; };

  y = 16;
  doc.setTextColor(...INK); doc.setFont("helvetica", "bold"); doc.setFontSize(17);
  doc.text("APESPOT WI-FI", pageW / 2, y, { align: "center" }); y += 6;
  doc.setFont("helvetica", "normal"); doc.setFontSize(10.5); doc.setTextColor(...MUTE);
  doc.text("Liste des clients", pageW / 2, y, { align: "center" }); y += 5;
  doc.setFontSize(9);
  const dateGen = new Date().toLocaleDateString("fr-FR", { day: "2-digit", month: "2-digit", year: "numeric" });
  doc.text(`Filtre : ${filterLabel}  ·  ${clients.length} client${clients.length > 1 ? "s" : ""}  ·  Généré le ${dateGen}`, pageW / 2, y, { align: "center" }); y += 5;
  doc.setDrawColor(62, 216, 195); doc.setLineWidth(0.8);
  doc.line(pageW / 2 - 18, y, pageW / 2 + 18, y); y += 8;

  const cols = [
    { w: 0.20, header: "Client" },
    { w: 0.19, header: "Offre" },
    { w: 0.17, header: "Téléphone" },
    { w: 0.14, header: "Serveur" },
    { w: 0.12, header: "Échéance" },
    { w: 0.08, header: "Jours", align: "right" },
    { w: 0.10, header: "Statut" },
  ];
  const xs = []; let acc = marginX; cols.forEach((c) => { xs.push(acc); acc += c.w * contentW; });
  const headH = 8, rowH = 7;
  const drawHeader = () => {
    doc.setFillColor(...HEAD); doc.rect(marginX, y, contentW, headH, "F");
    doc.setFont("helvetica", "bold"); doc.setFontSize(8); doc.setTextColor(...MUTE);
    cols.forEach((c, i) => {
      const tx = c.align === "right" ? xs[i] + c.w * contentW - 2 : xs[i] + 2;
      doc.text(c.header.toUpperCase(), tx, y + 5.2, { align: c.align === "right" ? "right" : "left" });
    });
    doc.setDrawColor(...LINE); doc.setLineWidth(0.3); doc.line(marginX, y + headH, marginX + contentW, y + headH);
    y += headH;
  };
  drawHeader();
  clients.forEach((c, idx) => {
    if (y + rowH > bottomLimit) { newPage(); drawHeader(); }
    if (idx % 2 === 0) { doc.setFillColor(...ZEBRA); doc.rect(marginX, y, contentW, rowH, "F"); }
    const cells = [
      { t: c.nom || "" },
      { t: c.offre || "—" },
      { t: c.telephone || "—" },
      { t: c.serveur || "—" },
      { t: c.dateExp ? fmtDate(c.dateExp) : "—" },
      { t: (c.jours === null || c.jours === undefined) ? "—" : (c.jours > 0 ? "+" : "") + c.jours, align: "right" },
      { t: statutTxt(c.statut), color: statutColor(c.statut) },
    ];
    doc.setFont("helvetica", "normal"); doc.setFontSize(8);
    cells.forEach((cell, i) => {
      doc.setTextColor(...(cell.color || INK));
      const col = cols[i];
      const tx = col.align === "right" ? xs[i] + col.w * contentW - 2 : xs[i] + 2;
      doc.text(String(cell.t), tx, y + 5, { align: col.align === "right" ? "right" : "left", maxWidth: col.w * contentW - 4 });
    });
    doc.setDrawColor(...LINE); doc.setLineWidth(0.2); doc.line(marginX, y + rowH, marginX + contentW, y + rowH);
    y += rowH;
  });
  if (clients.length === 0) {
    doc.setFont("helvetica", "italic"); doc.setFontSize(9); doc.setTextColor(...MUTE);
    doc.text("Aucun client pour ce filtre.", marginX + 2, y + 6);
  }
  doc.save(`clients_apespot_${new Date().toISOString().slice(0, 10)}.pdf`);
}

// Historique des paiements/réabonnements en PDF réel (jsPDF). La colonne Note
// reprend qui a réactivé (via WhatsApp ou via la fiche). Multi-pages.
async function generatePaymentsPDF(payments, periodeLabel) {
  const { default: jsPDF } = await import("jspdf");
  const doc = new jsPDF({ unit: "mm", format: "a4" });
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const marginX = 12;
  const contentW = pageW - marginX * 2;
  const bottomLimit = pageH - 14;
  let y = 0;

  const INK = [14, 21, 32], MUTE = [92, 108, 126];
  const LINE = [226, 230, 235], ZEBRA = [244, 246, 248], HEAD = [240, 243, 246];
  const newPage = () => { doc.addPage(); y = 14; };
  const total = payments.reduce((s, p) => s + (Number(p.montant) || 0), 0);

  y = 16;
  doc.setTextColor(...INK); doc.setFont("helvetica", "bold"); doc.setFontSize(17);
  doc.text("APESPOT WI-FI", pageW / 2, y, { align: "center" }); y += 6;
  doc.setFont("helvetica", "normal"); doc.setFontSize(10.5); doc.setTextColor(...MUTE);
  doc.text("Historique des réabonnements", pageW / 2, y, { align: "center" }); y += 5;
  doc.setFontSize(9);
  const dateGen = new Date().toLocaleDateString("fr-FR", { day: "2-digit", month: "2-digit", year: "numeric" });
  // Séparateur de milliers = espace ASCII normal (la police du PDF n'affiche pas
  // correctement l'espace fine insérée par toLocaleString → « 10 300 » devenait « 1 0 / 3 0 0 »).
  const grouper = (n) => String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  doc.text(`${periodeLabel}  ·  ${payments.length} paiement${payments.length > 1 ? "s" : ""}  ·  Total ${grouper(total)} F  ·  Généré le ${dateGen}`, pageW / 2, y, { align: "center" }); y += 5;
  doc.setDrawColor(62, 216, 195); doc.setLineWidth(0.8);
  doc.line(pageW / 2 - 18, y, pageW / 2 + 18, y); y += 8;

  const cols = [
    { w: 0.18, header: "Client" },
    { w: 0.12, header: "Montant", align: "right" },
    { w: 0.11, header: "Mode" },
    { w: 0.12, header: "Date" },
    { w: 0.14, header: "Nouv. exp." },
    { w: 0.33, header: "Note" },
  ];
  const xs = []; let acc = marginX; cols.forEach((c) => { xs.push(acc); acc += c.w * contentW; });
  const headH = 8, rowH = 7;
  const drawHeader = () => {
    doc.setFillColor(...HEAD); doc.rect(marginX, y, contentW, headH, "F");
    doc.setFont("helvetica", "bold"); doc.setFontSize(8); doc.setTextColor(...MUTE);
    cols.forEach((c, i) => {
      const tx = c.align === "right" ? xs[i] + c.w * contentW - 2 : xs[i] + 2;
      doc.text(c.header.toUpperCase(), tx, y + 5.2, { align: c.align === "right" ? "right" : "left" });
    });
    doc.setDrawColor(...LINE); doc.setLineWidth(0.3); doc.line(marginX, y + headH, marginX + contentW, y + headH);
    y += headH;
  };
  drawHeader();
  const fmtMontant = (m) => grouper(m);
  payments.forEach((p, idx) => {
    if (y + rowH > bottomLimit) { newPage(); drawHeader(); }
    if (idx % 2 === 0) { doc.setFillColor(...ZEBRA); doc.rect(marginX, y, contentW, rowH, "F"); }
    const cells = [
      { t: p.clientNom || "" },
      { t: fmtMontant(p.montant), align: "right" },
      { t: p.mode || "—" },
      { t: p.date ? fmtDate(p.date) : "—" },
      { t: p.newExpiration ? fmtDate(p.newExpiration) : "—" },
      { t: p.note || "—" },
    ];
    doc.setFont("helvetica", "normal"); doc.setFontSize(8);
    cells.forEach((cell, i) => {
      doc.setTextColor(...INK);
      const col = cols[i];
      const tx = col.align === "right" ? xs[i] + col.w * contentW - 2 : xs[i] + 2;
      doc.text(String(cell.t), tx, y + 5, { align: col.align === "right" ? "right" : "left", maxWidth: col.w * contentW - 4 });
    });
    doc.setDrawColor(...LINE); doc.setLineWidth(0.2); doc.line(marginX, y + rowH, marginX + contentW, y + rowH);
    y += rowH;
  });
  if (payments.length === 0) {
    doc.setFont("helvetica", "italic"); doc.setFontSize(9); doc.setTextColor(...MUTE);
    doc.text("Aucun paiement pour cette période.", marginX + 2, y + 6);
  } else {
    // Ligne TOTAL en bas du tableau.
    const totalRowH = 8;
    if (y + totalRowH > bottomLimit) { newPage(); }
    doc.setFillColor(...HEAD); doc.rect(marginX, y, contentW, totalRowH, "F");
    doc.setFont("helvetica", "bold"); doc.setFontSize(9); doc.setTextColor(...INK);
    doc.text("TOTAL", xs[0] + 2, y + 5.4, { align: "left" });
    // Montant total aligné à droite de la colonne Montant.
    const xMontantRight = xs[1] + cols[1].w * contentW - 2;
    doc.text(`${grouper(total)} F`, xMontantRight, y + 5.4, { align: "right" });
    doc.setDrawColor(...MUTE); doc.setLineWidth(0.4); doc.rect(marginX, y, contentW, totalRowH);
    y += totalRowH;
  }
  doc.save(`paiements_apespot_${new Date().toISOString().slice(0, 10)}.pdf`);
}

export default function AlerteClientWifi() {
  // ---- Rôle / authentification (PIN partagé pour Admin/Technicien, code unique pour Client) ----
  const [role, setRole] = useState(null); // null | 'admin' | 'technicien' | 'client'
  const [authClient, setAuthClient] = useState(null); // fiche du client connecté (rôle 'client')
  const [authUser, setAuthUser] = useState(null); // compte connecté (rôle 'admin' ou 'technicien')
  const [sessionChecked, setSessionChecked] = useState(false); // évite un flash de l'écran de connexion pendant la restauration
  const lastActivityRef = useRef(Date.now());
  const [sessionWarningSeconds, setSessionWarningSeconds] = useState(0); // > 0 = avertissement affiché

  const [tab, setTab] = useState(() => localStorage.getItem("apespot-admin-tab") || "dashboard");
  const tabsRef = useRef(null);
  useEffect(() => {
    ecrireStockageLocal("apespot-admin-tab", tab);
  }, [tab]);


  const [clients, setClients] = useState([]);
  const [payments, setPayments] = useState([]);
  const [versements, setVersements] = useState([]);
  const [messages, setMessages] = useState([]);
  const [complaints, setComplaints] = useState([]);
  const [users, setUsers] = useState([]);
  const [paymentRequests, setPaymentRequests] = useState([]);
  const [ticketRequests, setTicketRequests] = useState([]);
  const [ticketDurations, setTicketDurations] = useState([]);
  const [officeLocation, setOfficeLocation] = useState(null); // { lat, lng } | null
  const [fuelRatePerKm, setFuelRatePerKm] = useState(DEFAULT_FUEL_RATE_PER_KM);
  const [fuelExpenses, setFuelExpenses] = useState([]);
  const [expenseLines, setExpenseLines] = useState([]);
  const [perdiemExpenses, setPerdiemExpenses] = useState([]);
  const [otherExpenses, setOtherExpenses] = useState([]);
  const [activityLog, setActivityLog] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  // Fait défiler la barre d'onglets jusqu'à l'onglet actif. Dépend aussi de
  // `role`, `loading` et `sessionChecked` : à la reconnexion, l'écran admin
  // n'est pas recréé (contrairement à un rafraîchissement) ET la barre n'est
  // rendue qu'une fois le chargement terminé. Sans ces dépendances, le contenu
  // s'affichait (ex. Dépenses) mais l'onglet restait hors écran, non sélectionné.
  useEffect(() => {
    if (loading || !sessionChecked || role !== "admin") return;
    let essais = 0, raf = 0, to = 0;
    const placer = () => {
      const bar = tabsRef.current;
      const actif = bar && bar.querySelector(".tab.active");
      if (!bar || !actif) {
        if (essais++ < 40) to = setTimeout(placer, 120);
        return;
      }
      const br = bar.getBoundingClientRect();
      const ar = actif.getBoundingClientRect();
      bar.scrollBy({ left: (ar.left - br.left) - (br.width - ar.width) / 2, behavior: "auto" });
    };
    raf = requestAnimationFrame(placer);
    return () => { cancelAnimationFrame(raf); clearTimeout(to); };
  }, [tab, role, loading, sessionChecked]);

  const demoLoadedRef = useRef(false);
  useEffect(() => {
    if (!SUPABASE_CONFIGURED) {
      if (demoLoadedRef.current) return;
      demoLoadedRef.current = true;
      const demoClients = loadLocal(LOCAL_CLIENTS_KEY, null) || SEED_CLIENTS.map((c) => ({ ...c, id: uid() }));
      const demoPayments = loadLocal(LOCAL_PAYMENTS_KEY, []);
      const demoMessages = loadLocal(LOCAL_MESSAGES_KEY, []);
      const demoComplaints = loadLocal(LOCAL_COMPLAINTS_KEY, []);
      const demoPaymentRequests = loadLocal(LOCAL_PAYMENT_REQUESTS_KEY, []);
      const demoTicketRequests = loadLocal(LOCAL_TICKET_REQUESTS_KEY, []);
      const demoTicketDurations = loadLocal(LOCAL_TICKET_DURATIONS_KEY, null) || ["1h", "3h", "6h", "12h", "24h"].map((label, i) => ({ id: uid(), label, sortOrder: i }));
      const demoOfficeLocation = loadLocal(LOCAL_OFFICE_LOCATION_KEY, null);
      const demoFuelRate = loadLocal(LOCAL_FUEL_RATE_KEY, DEFAULT_FUEL_RATE_PER_KM);
      const demoFuelExpenses = loadLocal(LOCAL_FUEL_EXPENSES_KEY, []);
      const demoExpenseLines = loadLocal(LOCAL_EXPENSE_LINES_KEY, []);
      const demoPerdiem = loadLocal(LOCAL_PERDIEM_KEY, []);
      const demoOtherExpenses = loadLocal(LOCAL_OTHER_EXPENSES_KEY, []);
      const demoUsers = loadLocal(LOCAL_USERS_KEY, null) || [
        { id: uid(), nom: "Admin", role: "admin", pin: DEFAULT_ADMIN_PIN, isPrincipal: true, createdAt: new Date().toISOString() },
        { id: uid(), nom: "Technicien", role: "technicien", pin: DEFAULT_TECH_PIN, createdAt: new Date().toISOString() },
      ];
      saveLocal(LOCAL_CLIENTS_KEY, demoClients);
      saveLocal(LOCAL_USERS_KEY, demoUsers);
      saveLocal(LOCAL_TICKET_DURATIONS_KEY, demoTicketDurations);
      setClients(demoClients);
      setPayments(demoPayments);
      setVersements(loadLocal(LOCAL_VERSEMENTS_KEY, []));
      setMessages(demoMessages);
      setComplaints(demoComplaints);
      setUsers(demoUsers);
      setPaymentRequests(demoPaymentRequests);
      setTicketRequests(demoTicketRequests);
      setTicketDurations(demoTicketDurations);
      setOfficeLocation(demoOfficeLocation);
      setFuelRatePerKm(demoFuelRate);
      setFuelExpenses(demoFuelExpenses);
      setExpenseLines(demoExpenseLines);
      setPerdiemExpenses(demoPerdiem);
      setOtherExpenses(demoOtherExpenses);
      setLoading(false);
      return;
    }
    // Mode connecté : les données ne se chargent qu'une fois connecté —
    // le proxy /api/db refuse toute requête sans jeton de session valide.
    if (!sessionChecked) return;
    if (!role || !sessionToken) {
      setLoading(false);
      return;
    }
    setLoading(true);
    (async () => {
      try {
        const [c, p, m, cp, u, pr, tr, td, st, fe, el, pd, oe, al, vs] = await Promise.all([
          safeFetch("clients", fetchClients),
          safeFetch("paiements", fetchPayments),
          safeFetch("messages", fetchMessages),
          safeFetch("réclamations", fetchComplaints),
          safeFetch("utilisateurs", fetchUsers),
          safeFetch("demandes de paiement", fetchPaymentRequests),
          safeFetch("demandes de tickets", fetchTicketRequests),
          safeFetch("durées de tickets", fetchTicketDurations),
          safeFetch("paramètres", fetchSettings),
          safeFetch("frais de carburant", fetchFuelExpenses),
          safeFetch("lignes de dépenses", fetchExpenseLines),
          safeFetch("perdiem", fetchPerdiem),
          safeFetch("autres dépenses", fetchOtherExpenses),
          safeFetch("journal d'activité", fetchActivityLog),
          safeFetch("versements", fetchVersements),
        ]);
        // On ne remplace un état que si sa donnée est bien arrivée (≠ null) :
        // une table en échec conserve les valeurs précédentes.
        if (c !== null) setClients(c);
        if (p !== null) setPayments(p);
        if (vs !== null) setVersements(vs);
        if (m !== null) setMessages(m);
        if (cp !== null) setComplaints(cp);
        if (u !== null) setUsers(u);
        if (pr !== null) setPaymentRequests(pr);
        if (tr !== null) setTicketRequests(tr);
        if (el !== null) setExpenseLines(el);
        if (pd !== null) setPerdiemExpenses(pd);
        if (oe !== null) setOtherExpenses(oe);
        if (al !== null) setActivityLog(al);
        if (td !== null) setTicketDurations(td);
        if (st && st.office_lat && st.office_lng) setOfficeLocation({ lat: parseFloat(st.office_lat), lng: parseFloat(st.office_lng) });
        if (st && st.fuel_rate_per_km) setFuelRatePerKm(parseFloat(st.fuel_rate_per_km));
        if (fe !== null) setFuelExpenses(fe);
        if (tr !== null) { expireOldTicketsHandler(tr); trimTicketRequestsHandler(tr); }
        if (c === null) setLoadError("Synchronisation incomplète — vérifie ta connexion internet ; certaines données peuvent manquer.");
        else setLoadError("");
      } catch (e) {
        console.error(e);
        setLoadError("Connexion au serveur impossible. Vérifie les variables SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY / APP_SESSION_SECRET sur Vercel.");
      } finally {
        setLoading(false);
      }
    })();
  }, [sessionChecked, role]);

  // Rafraîchissement automatique (toutes les 10 min, et seulement quand l'onglet
  // est visible), pour voir les nouvelles réclamations / messages / demandes sans
  // recharger la page. Objectif : limiter fortement les lectures Supabase — les
  // actions de l'utilisateur mettent déjà l'écran à jour localement ; ce cycle ne
  // sert qu'à refléter ce que FONT LES AUTRES. On relit aussi au retour sur l'onglet.
  useEffect(() => {
    if (!SUPABASE_CONFIGURED || !role) return;
    const rafraichir = async () => {
      // B : aucune lecture quand l'onglet est en arrière-plan (économie de quota).
      if (document.visibilityState === "hidden") return;
      try {
        const debutTick = Date.now();
        const [c, p, m, cp, u, pr, tr, td, st, fe, el, pd, oe, al, vs] = await Promise.all([
          safeFetch("clients", fetchClients),
          safeFetch("paiements", fetchPayments),
          safeFetch("messages", fetchMessages),
          safeFetch("réclamations", fetchComplaints),
          safeFetch("utilisateurs", fetchUsers),
          safeFetch("demandes de paiement", fetchPaymentRequests),
          safeFetch("demandes de tickets", fetchTicketRequests),
          safeFetch("durées de tickets", fetchTicketDurations),
          safeFetch("paramètres", fetchSettings),
          safeFetch("frais de carburant", fetchFuelExpenses),
          safeFetch("lignes de dépenses", fetchExpenseLines),
          safeFetch("perdiem", fetchPerdiem),
          safeFetch("autres dépenses", fetchOtherExpenses),
          safeFetch("journal d'activité", fetchActivityLog),
          safeFetch("versements", fetchVersements),
        ]);
        // Si une écriture utilisateur a eu lieu PENDANT ces lectures, la
        // réponse peut être antérieure à cette écriture : on ignore ce tick
        // pour ne pas faire « revenir en arrière » l'action (le prochain tick
        // reconciliera). La présence (battement 60 s) est exclue de ce garde.
        if (horodatageDerniereEcriture >= debutTick) return;
        // Un tick de rafraîchissement qui échoue (réseau) ne doit JAMAIS
        // vider l'écran : on ne remplace que les données réellement reçues.
        if (c !== null) setClients(c);
        if (p !== null) setPayments(p);
        if (vs !== null) setVersements(vs);
        if (m !== null) setMessages(m);
        if (cp !== null) setComplaints(cp);
        if (u !== null) setUsers(u);
        if (pr !== null) setPaymentRequests(pr);
        if (tr !== null) setTicketRequests(tr);
        if (td !== null) setTicketDurations(td);
        if (st && st.office_lat && st.office_lng) setOfficeLocation({ lat: parseFloat(st.office_lat), lng: parseFloat(st.office_lng) });
        if (st && st.fuel_rate_per_km) setFuelRatePerKm(parseFloat(st.fuel_rate_per_km));
        if (fe !== null) setFuelExpenses(fe);
        if (el !== null) setExpenseLines(el);
        if (pd !== null) setPerdiemExpenses(pd);
        if (oe !== null) setOtherExpenses(oe);
        if (al !== null) setActivityLog(al);
        if (tr !== null) { expireOldTicketsHandler(tr); trimTicketRequestsHandler(tr); }
      } catch (e) {
        console.error("Rafraîchissement automatique échoué:", e);
      }
    };
    // A : 90 s → 10 min (bien suffisant pour refléter les actions des autres).
    const t = setInterval(rafraichir, 10 * 60 * 1000);
    // B : relire une seule fois dès qu'on revient sur l'onglet, au lieu de sonder
    // en continu en arrière-plan.
    const onVisible = () => { if (document.visibilityState === "visible") rafraichir(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => { clearInterval(t); document.removeEventListener("visibilitychange", onVisible); };
  }, [role]);

  // En mode démo (sans Supabase), on sauvegarde localement à chaque changement.
  useEffect(() => {
    if (!SUPABASE_CONFIGURED && !loading) saveLocal(LOCAL_CLIENTS_KEY, clients);
  }, [clients, loading]);
  useEffect(() => {
    if (!SUPABASE_CONFIGURED && !loading) saveLocal(LOCAL_PAYMENTS_KEY, payments);
  }, [payments, loading]);
  useEffect(() => {
    if (!SUPABASE_CONFIGURED && !loading) saveLocal(LOCAL_VERSEMENTS_KEY, versements);
  }, [versements, loading]);
  useEffect(() => {
    if (!SUPABASE_CONFIGURED && !loading) saveLocal(LOCAL_MESSAGES_KEY, messages);
  }, [messages, loading]);
  useEffect(() => {
    if (!SUPABASE_CONFIGURED && !loading) saveLocal(LOCAL_COMPLAINTS_KEY, complaints);
  }, [complaints, loading]);
  useEffect(() => {
    if (!SUPABASE_CONFIGURED && !loading) saveLocal(LOCAL_USERS_KEY, users);
  }, [users, loading]);
  useEffect(() => {
    if (!SUPABASE_CONFIGURED && !loading) saveLocal(LOCAL_PAYMENT_REQUESTS_KEY, paymentRequests);
  }, [paymentRequests, loading]);
  useEffect(() => {
    if (!SUPABASE_CONFIGURED && !loading) saveLocal(LOCAL_TICKET_REQUESTS_KEY, ticketRequests);
  }, [ticketRequests, loading]);
  useEffect(() => {
    if (!SUPABASE_CONFIGURED && !loading) saveLocal(LOCAL_TICKET_DURATIONS_KEY, ticketDurations);
  }, [ticketDurations, loading]);
  useEffect(() => {
    if (!SUPABASE_CONFIGURED && !loading) saveLocal(LOCAL_OFFICE_LOCATION_KEY, officeLocation);
  }, [officeLocation, loading]);
  useEffect(() => {
    if (!SUPABASE_CONFIGURED && !loading) saveLocal(LOCAL_FUEL_RATE_KEY, fuelRatePerKm);
  }, [fuelRatePerKm, loading]);
  useEffect(() => {
    if (!SUPABASE_CONFIGURED && !loading) saveLocal(LOCAL_FUEL_EXPENSES_KEY, fuelExpenses);
  }, [fuelExpenses, loading]);
  useEffect(() => {
    if (!SUPABASE_CONFIGURED && !loading) saveLocal(LOCAL_EXPENSE_LINES_KEY, expenseLines);
  }, [expenseLines, loading]);
  useEffect(() => {
    if (!SUPABASE_CONFIGURED && !loading) saveLocal(LOCAL_PERDIEM_KEY, perdiemExpenses);
  }, [perdiemExpenses, loading]);
  useEffect(() => {
    if (!SUPABASE_CONFIGURED && !loading) saveLocal(LOCAL_OTHER_EXPENSES_KEY, otherExpenses);
  }, [otherExpenses, loading]);

  // ---------- Session persistante (survit à une actualisation) + déconnexion après inactivité ----------

  // Restaure la session sauvegardée au démarrage (une seule fois). La fiche du
  // compte connecté est stockée avec la session : plus besoin d'attendre le
  // chargement des données (qui, en mode connecté, exige d'être connecté).
  useEffect(() => {
    try {
      const raw = localStorage.getItem(SESSION_KEY);
      if (raw) {
        const session = JSON.parse(raw);
        const stillValid =
          session && session.role &&
          (Date.now() - (session.lastActivity || 0) <= INACTIVITY_LIMIT_MS) &&
          (!SUPABASE_CONFIGURED || Boolean(sessionToken));
        if (stillValid && session.role === "client" && session.client) {
          lastActivityRef.current = Date.now();
          setAuthClient(session.client);
          setRole("client");
        } else if (stillValid && (session.role === "admin" || session.role === "technicien") && session.user) {
          lastActivityRef.current = Date.now();
          setAuthUser(session.user);
          setRole(session.role);
        } else {
          localStorage.removeItem(SESSION_KEY);
          if (SUPABASE_CONFIGURED) setSessionToken(null);
        }
      }
    } catch (e) {
      console.error(e);
    }
    setSessionChecked(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Sauvegarde la session à chaque connexion / changement de compte.
  useEffect(() => {
    if (!sessionChecked) return;
    try {
      if (!role) {
        localStorage.removeItem(SESSION_KEY);
        return;
      }
      localStorage.setItem(SESSION_KEY, JSON.stringify({
        role,
        user: authUser || null,
        client: authClient || null,
        lastActivity: lastActivityRef.current,
      }));
    } catch { /* stockage indisponible : la session ne survit pas au rechargement, sans plus */ }
  }, [role, authUser, authClient, sessionChecked]);

  // Suit l'activité de l'utilisateur et déconnecte après 2 minutes d'inactivité.
  useEffect(() => {
    if (!role) return;

    const bump = () => {
      lastActivityRef.current = Date.now();
      setSessionWarningSeconds(0);
      try {
        const raw = localStorage.getItem(SESSION_KEY);
        if (raw) {
          const session = JSON.parse(raw);
          session.lastActivity = lastActivityRef.current;
          localStorage.setItem(SESSION_KEY, JSON.stringify(session));
        }
      } catch (e) { /* ignore */ }
    };

    const events = ["mousedown", "pointerdown", "keydown", "input", "touchstart", "touchmove", "scroll", "wheel"];
    events.forEach((ev) => window.addEventListener(ev, bump, { passive: true }));
    // focus/blur ne remontent pas naturellement (pas de bubbling) : on les capte en phase de capture.
    window.addEventListener("focus", bump, true);

    const interval = setInterval(() => {
      const elapsed = Date.now() - lastActivityRef.current;
      if (elapsed > INACTIVITY_LIMIT_MS) {
        localStorage.removeItem(SESSION_KEY);
        setSessionToken(null);
        setRole(null);
        setAuthUser(null);
        setAuthClient(null);
        setSessionWarningSeconds(0);
      } else if (elapsed > INACTIVITY_LIMIT_MS - INACTIVITY_WARNING_MS) {
        setSessionWarningSeconds(Math.ceil((INACTIVITY_LIMIT_MS - elapsed) / 1000));
      } else {
        setSessionWarningSeconds(0);
      }
    }, 1000);

    return () => {
      events.forEach((ev) => window.removeEventListener(ev, bump));
      window.removeEventListener("focus", bump, true);
      clearInterval(interval);
    };
  }, [role]);

  // ---------- Présence « personnel en ligne » (pour la relance automatique) ----------
  // Tant qu'un membre du personnel a l'app ouverte, on signale discrètement au
  // serveur « je suis là » (toutes les 3 min + au retour sur l'onglet ; bien en
  // dessous de la fenêtre de 10 min utilisée pour la relance). Cela
  // permet à /api/relance-activite de n'envoyer les rappels QUE si personne n'a
  // ouvert l'app depuis 10 min. Best-effort : n'interrompt jamais l'usage, et
  // ne concerne que le personnel (une session client ne compte pas comme « vu »).
  useEffect(() => {
    if (role !== "admin" && role !== "technicien") return;
    if (!SUPABASE_CONFIGURED) return;

    let annule = false;
    const signaler = () => {
      if (annule || document.visibilityState === "hidden") return;
      sbFetch("wifi_presence?on_conflict=id", {
        method: "POST",
        body: JSON.stringify({
          id: 1,
          last_seen_at: new Date().toISOString(),
          last_seen_by: (authUser && authUser.nom) || role,
        }),
        headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      }).catch(() => { /* présence best-effort : on ignore les erreurs */ });
    };

    signaler();
    const interval = setInterval(signaler, 3 * 60 * 1000);
    const onVisible = () => { if (document.visibilityState === "visible") signaler(); };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", signaler, true);

    return () => {
      annule = true;
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", signaler, true);
    };
  }, [role, authUser]);

  // Session expirée côté serveur (401) : sbFetch émet un événement, on ramène
  // alors VRAIMENT l'app à l'écran de connexion (au lieu de la laisser figée,
  // « connectée » en apparence mais incapable de lire/écrire).
  useEffect(() => {
    const surExpiration = () => {
      setRole(null);
      setAuthUser(null);
      setAuthClient(null);
      setSessionToken(null);
      setSessionWarningSeconds(0);
      try { localStorage.removeItem(SESSION_KEY); } catch { /* ignore */ }
      showToast("Session expirée — reconnecte-toi.");
    };
    window.addEventListener("apespot-session-expiree", surExpiration);
    return () => window.removeEventListener("apespot-session-expiree", surExpiration);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- Alerts view state ----
  const [search, setSearch] = useState("");
  const [clientPageSize, setClientPageSize] = useState(40);
  const [filter, setFilter] = useState("ALL");
  const [serverFilter, setServerFilter] = useState("ALL");
  const [complaintFilter, setComplaintFilter] = useState("ALL");
  const [adminComplaintPageSize, setAdminComplaintPageSize] = useState(20);
  useEffect(() => {
    setAdminComplaintPageSize(20);
  }, [complaintFilter]);
  const [newComplaintModal, setNewComplaintModal] = useState(null); // null | { clientNom, reason, dateDebut, description }
  const [sortKey, setSortKey] = useState("jours");
  const [sortDir, setSortDir] = useState(1);
  const [clientModal, setClientModal] = useState(null); // null | { editingId, nom, offre, dateExp }
  const [userModal, setUserModal] = useState(null); // null | { editingId, nom, role, pin }
  const [deleteClientModal, setDeleteClientModal] = useState(null); // null | { client, code, input }
  const [expenseLineModal, setExpenseLineModal] = useState(null); // null | { editingId, nom, montant, dateExp, note }
  const [confirmWaModal, setConfirmWaModal] = useState(null); // null | { titre, nom, telephone, message, contexte, onAfter }
  const [bonusStep, setBonusStep] = useState(null); // null | "unit" | { unit }
  const [broadcastModal, setBroadcastModal] = useState({ title: "APESPOT WI-FI", body: "" });
  const [busyBroadcast, setBusyBroadcast] = useState(false);
  const sendBroadcastNotification = async () => {
    if (busyBroadcast) return;
    setBusyBroadcast(true);
    try {
      const res = await fetch("/api/send-daily-reminder", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        body: JSON.stringify({ title: broadcastModal.title || "APESPOT WI-FI", body: broadcastModal.body }),
      });
      const data = await res.json();
      if (data.ok) {
        showToast(`Notification envoyée à ${data.sent}/${data.total} appareil(s).`);
        setBroadcastModal((m) => ({ ...m, body: "" }));
      } else {
        showToast("Erreur : " + (data.error || "envoi impossible."));
      }
    } catch (e) {
      console.error(e);
      showToast("Erreur d'envoi de la notification.");
    } finally {
      setBusyBroadcast(false);
    }
  };

  const [bonusAmount, setBonusAmount] = useState("");
  const [perdiemModal, setPerdiemModal] = useState(null); // null | { editingId, personneNom, personneId, montant, note }
  const [otherExpenseModal, setOtherExpenseModal] = useState(null); // null | { editingId, description, montant }
  const [expenseSubTab, setExpenseSubTab] = useState("carburant"); // carburant | lignes | perdiem | autres
  const [fuelStatusFilter, setFuelStatusFilter] = useState("a_payer"); // a_payer | paye — onglet Impayés/Payés des déplacements
  const [perdiemStatusFilter, setPerdiemStatusFilter] = useState("a_payer"); // idem pour les perdiem
  const [busyUploadId, setBusyUploadId] = useState(null);
  const [busyFuelId, setBusyFuelId] = useState(null); // id de la réclamation en cours d'enregistrement, ou "tour"
  const [busyPerdiem, setBusyPerdiem] = useState(false);
  const [busyOtherExpense, setBusyOtherExpense] = useState(false);
  const [busySaveExpenseLine, setBusySaveExpenseLine] = useState(false);
  const [busySaveClient, setBusySaveClient] = useState(false);
  const [busySaveUser, setBusySaveUser] = useState(false);
  const [busySavePayment, setBusySavePayment] = useState(false);
  const [paymentConfirmOpen, setPaymentConfirmOpen] = useState(false);
  const [rejectPaymentModal, setRejectPaymentModal] = useState(null); // null | { request, reason }
  const [complaintReplyDrafts, setComplaintReplyDrafts] = useState({}); // { [complaintId]: text }
  const [busyComplaintReplyId, setBusyComplaintReplyId] = useState(null);
  const [activeThreadClient, setActiveThreadClient] = useState(null);
  const [adminReplyText, setAdminReplyText] = useState("");
  const [busyAdminMsg, setBusyAdminMsg] = useState(false);
  const [newMsgClientNom, setNewMsgClientNom] = useState("");
  const [resetAppModal, setResetAppModal] = useState(null); // null | { code, input }
  const [rowActionsClient, setRowActionsClient] = useState(null); // client currently shown in the row-actions sheet

  // ---- Payments view state ----
  const [paySearch, setPaySearch] = useState("");
  const [paymentPageSize, setPaymentPageSize] = useState(50);
  const [modeFilter, setModeFilter] = useState("ALL");
  useEffect(() => {
    setPaymentPageSize(50);
  }, [modeFilter, paySearch]);
  const [sortKeyP, setSortKeyP] = useState("date");
  const [sortDirP, setSortDirP] = useState(-1);
  const [paymentModal, setPaymentModal] = useState(null); // null | {editingId, clientNom, montant, mode, date, newExpiration, note}
  const [pendingRequestId, setPendingRequestId] = useState(null); // demande de paiement en cours de validation

  const [toast, setToast] = useState("");
  const [bilanOpen, setBilanOpen] = useState(false);
  const [bilanMonth, setBilanMonth] = useState(() => {
    const n = new Date();
    return n.getFullYear() + "-" + String(n.getMonth() + 1).padStart(2, "0");
  });
  // Onglet Bilan complet : portée = "courante" (période de caisse, par défaut) ou "mois".
  const [bilanScope, setBilanScope] = useState("courante");
  const [bilanMois, setBilanMois] = useState(() => {
    const n = new Date();
    return n.getFullYear() + "-" + String(n.getMonth() + 1).padStart(2, "0");
  });
  const showToast = useCallback((msg) => {
    setToast(msg);
    window.clearTimeout(showToast._t);
    showToast._t = window.setTimeout(() => setToast(""), 2400);
  }, []);

  // Journal d'activité : ne bloque et ne casse jamais l'action en cours, même si l'écriture échoue.
  const logActivity = (action, details) => {
    const entry = { actorNom: authUser?.nom || "Système", actorRole: authUser?.role || null, action, details };
    setActivityLog((l) => [{ id: uid(), ...entry, createdAt: new Date().toISOString() }, ...l].slice(0, 500));
    if (SUPABASE_CONFIGURED) {
      insertActivityLogRow(entry).catch((e) => console.error("Erreur journal d'activité :", e));
    }
  };

  const copyToClipboard = async (text) => {
    try {
      await navigator.clipboard.writeText(text);
      showToast("Copié dans le presse-papier ✓");
    } catch (e) {
      console.error(e);
      showToast("Impossible de copier automatiquement.");
    }
  };

  // ---------- Derived data ----------
  const enrichedClients = useMemo(
    () => clients.map((c) => ({ ...c, ...computeStatus(c.dateExp) })),
    [clients]
  );

  const stats = useMemo(
    () => ({
      expire: enrichedClients.filter((c) => c.statut === "EXPIRE").length,
      attention: enrichedClients.filter((c) => c.statut === "ATTENTION").length,
      ok: enrichedClients.filter((c) => c.statut === "OK").length,
      total: enrichedClients.length,
    }),
    [enrichedClients]
  );

  useEffect(() => {
    setClientPageSize(40);
  }, [filter, search, serverFilter]);

  const availableServers = useMemo(() => {
    const set = new Set(clients.map((c) => (c.serveur || "").trim()).filter(Boolean));
    return [...set].sort();
  }, [clients]);

  // ---- Diffusion (campagnes WhatsApp) — admin principal ----
  const CIBLE_LABEL = { tous: "Tous les clients", expires: "Clients expirés", bientot: "Expire bientôt (0-4j)", ajour: "Clients à jour", zone: "Zone" };
  const [diffusionForm, setDiffusionForm] = useState({ message: "", cible: "expires", zone: "", inclureNom: true });
  const [busyDiffusion, setBusyDiffusion] = useState(false);
  const [diffusions, setDiffusions] = useState([]);
  // Bonus (jours offerts) : chargés pour le compteur du Bilan. N'affecte pas la caisse.
  const [bonuses, setBonuses] = useState([]);
  const fetchBonuses = useCallback(async () => {
    if (!SUPABASE_CONFIGURED) { setBonuses([]); return; }
    try {
      const data = await sbFetch("wifi_bonus?select=*&order=created_at.desc");
      setBonuses((data || []).map((r) => ({ id: r.id, clientNom: r.client_nom, jours: r.jours, quantite: r.quantite, unite: r.unite, date: r.date, par: r.par })));
    } catch (e) { console.error(e); }
  }, []);
  useEffect(() => { if (tab === "bilan") fetchBonuses(); }, [tab, fetchBonuses]);

  // ---- Réactivations programmées (réabonnement automatique à une date future) ----
  const [reactsProg, setReactsProg] = useState([]);
  const [reactProgModal, setReactProgModal] = useState(null);
  const fetchReactsProg = useCallback(async () => {
    if (!SUPABASE_CONFIGURED) { setReactsProg([]); return; }
    try {
      const data = await sbFetch("wifi_reactivations_programmees?statut=eq.en_attente&select=*&order=date_prevue.asc");
      setReactsProg((data || []).map((r) => ({ id: r.id, clientId: r.client_id, clientNom: r.client_nom, telephone: r.telephone, datePrevue: r.date_prevue, montant: r.montant, mode: r.mode, creePar: r.cree_par })));
    } catch (e) { console.error(e); }
  }, []);
  useEffect(() => { if (authUser?.role === "admin") fetchReactsProg(); }, [authUser, fetchReactsProg]);
  // Réactivation programmée EN ATTENTE pour un client donné (ou null).
  const clientScheduledReact = (client) => (client && reactsProg.find((r) => r.clientId === client.id || (r.clientNom || "").trim().toLowerCase() === (client.nom || "").trim().toLowerCase())) || null;
  // Ouvre le formulaire de programmation, pré-rempli avec le dernier paiement du client.
  const openReactProg = (client) => {
    const nomKey = (client.nom || "").trim().toLowerCase();
    const last = payments
      .filter((p) => (p.clientNom || "").trim().toLowerCase() === nomKey)
      .sort((a, b) => (b.date || "").localeCompare(a.date || ""))[0];
    const todayStr = new Date().toISOString().slice(0, 10);
    const demain = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    const def = client.dateExp && client.dateExp > todayStr ? client.dateExp : demain;
    setReactProgModal({
      clientId: client.id,
      clientNom: client.nom,
      telephone: client.telephone || "",
      datePrevue: def,
      montant: last ? String(last.montant) : "",
      mode: last ? (last.mode || "Cash") : "Cash",
    });
  };
  const saveReactProg = async () => {
    const m = reactProgModal;
    if (!m) return;
    const todayStr = new Date().toISOString().slice(0, 10);
    if (!m.datePrevue || m.datePrevue <= todayStr) { showToast("Choisis une date future (après aujourd'hui)."); return; }
    const montant = Number(m.montant);
    if (!montant || montant <= 0) { showToast("Indique un montant valide."); return; }
    try {
      const ins = await sbFetch("wifi_reactivations_programmees", {
        method: "POST",
        body: JSON.stringify({
          client_id: m.clientId,
          client_nom: m.clientNom,
          telephone: m.telephone || null,
          date_prevue: m.datePrevue,
          montant,
          mode: m.mode || "Cash",
          statut: "en_attente",
          cree_par: authUser?.nom || null,
        }),
      });
      const row = Array.isArray(ins) ? ins[0] : ins;
      if (row && row.id) {
        setReactsProg((rs) => [...rs, { id: row.id, clientId: m.clientId, clientNom: m.clientNom, telephone: m.telephone, datePrevue: m.datePrevue, montant, mode: m.mode || "Cash", creePar: authUser?.nom || null }]);
      } else {
        fetchReactsProg();
      }
      logActivity("schedule_reactivation", `Réactivation programmée de "${m.clientNom}" le ${fmtDate(m.datePrevue)} · ${montant} F (${m.mode})`);
      showToast(`Réactivation de "${m.clientNom}" programmée le ${fmtDate(m.datePrevue)}.`);
      setReactProgModal(null);
    } catch (e) { console.error(e); showToast("Erreur d'enregistrement."); }
  };
  const cancelReactProg = async (id, clientNom) => {
    if (!window.confirm(`Annuler la réactivation programmée de "${clientNom}" ?`)) return;
    try {
      await sbFetch(`wifi_reactivations_programmees?id=eq.${encodeURIComponent(id)}`, { method: "DELETE" });
      setReactsProg((rs) => rs.filter((r) => r.id !== id));
      logActivity("cancel_scheduled_reactivation", `Réactivation programmée de "${clientNom}" annulée`);
      showToast("Réactivation programmée annulée.");
    } catch (e) { console.error(e); showToast("Erreur d'annulation."); }
  };
  const normServ = (s) => String(s || "").toUpperCase().replace(/SERVEUR/g, "").replace(/[^A-Z0-9]/g, "");
  const diffusionCount = useMemo(() => {
    const hasPhone = (c) => String(c.telephone || "").replace(/\D/g, "").length >= 8;
    let list = enrichedClients.filter(hasPhone);
    const f = diffusionForm.cible;
    if (f === "expires") list = list.filter((c) => c.statut === "EXPIRE");
    else if (f === "bientot") list = list.filter((c) => c.statut === "ATTENTION");
    else if (f === "ajour") list = list.filter((c) => c.statut === "ATTENTION" || c.statut === "OK");
    else if (f === "zone") list = list.filter((c) => normServ(c.serveur) === normServ(diffusionForm.zone));
    return list.length;
  }, [enrichedClients, diffusionForm]);
  const fetchDiffusions = useCallback(async () => {
    if (!SUPABASE_CONFIGURED) { setDiffusions([]); return; }
    try {
      const data = await sbFetch("wifi_diffusions?select=*&order=created_at.desc&limit=8");
      setDiffusions(data || []);
    } catch (e) { console.error(e); }
  }, []);
  useEffect(() => { if (tab === "diffusion") fetchDiffusions(); }, [tab, fetchDiffusions]);
  const sendDiffusion = async () => {
    if (busyDiffusion) return;
    if (!isPrincipalAdmin) { showToast("Réservé à l'admin principal."); return; }
    const msg = diffusionForm.message.trim();
    if (!msg) { showToast("Écris d'abord ton message."); return; }
    if (diffusionForm.cible === "zone" && !diffusionForm.zone) { showToast("Choisis une zone."); return; }
    if (!SUPABASE_CONFIGURED) { showToast("Disponible en production uniquement."); return; }
    const cibleTxt = diffusionForm.cible === "zone" ? `la zone ${diffusionForm.zone}` : (CIBLE_LABEL[diffusionForm.cible] || "").toLowerCase();
    if (!window.confirm(`Envoyer ce message à ${diffusionCount} client(s) (${cibleTxt}) ?\n\nL'envoi se fait progressivement (avec des pauses).`)) return;
    setBusyDiffusion(true);
    try {
      await sbFetch("wifi_diffusions", {
        method: "POST",
        body: JSON.stringify({
          message: msg,
          cible: diffusionForm.cible,
          zone: diffusionForm.cible === "zone" ? diffusionForm.zone : null,
          inclure_nom: diffusionForm.inclureNom,
          statut: "active",
          total: diffusionCount,
          cree_par: authUser?.nom || null,
        }),
      });
      showToast("Diffusion programmée ✓ L'envoi démarre dans les 2 min.");
      setDiffusionForm((f) => ({ ...f, message: "" }));
      await fetchDiffusions();
    } catch (e) {
      showToast("Erreur : " + e.message);
    } finally {
      setBusyDiffusion(false);
    }
  };
  const cancelDiffusion = async (id) => {
    if (!isPrincipalAdmin) return;
    if (!window.confirm("Arrêter cette diffusion ? Les messages déjà envoyés restent envoyés ; le reste ne partira pas.")) return;
    try {
      await sbFetch(`wifi_diffusions?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ statut: "annule" }) });
      await fetchDiffusions();
      showToast("Diffusion arrêtée.");
    } catch (e) { showToast("Erreur : " + e.message); }
  };

  const visibleClients = useMemo(() => {
    let rows = enrichedClients;
    if (filter !== "ALL") rows = rows.filter((c) => c.statut === filter);
    if (serverFilter !== "ALL") rows = rows.filter((c) => (c.serveur || "").trim() === serverFilter);
    if (search.trim()) {
      const t = search.trim().toLowerCase();
      rows = rows.filter(
        (c) => c.nom.toLowerCase().includes(t) || (c.offre || "").toLowerCase().includes(t)
      );
    }
    rows = [...rows].sort((a, b) => {
      let av = a[sortKey], bv = b[sortKey];
      if (sortKey === "jours") {
        av = av === null ? 9999999 : av;
        bv = bv === null ? 9999999 : bv;
      } else if (sortKey === "dateExp") {
        av = av || "9999-99-99";
        bv = bv || "9999-99-99";
      } else {
        av = (av || "").toString().toLowerCase();
        bv = (bv || "").toString().toLowerCase();
      }
      if (av < bv) return -1 * sortDir;
      if (av > bv) return 1 * sortDir;
      return 0;
    });
    return rows;
  }, [enrichedClients, filter, serverFilter, search, sortKey, sortDir]);

  const pendingRequests = useMemo(
    () => paymentRequests.filter((r) => r.status === "pending"),
    [paymentRequests]
  );

  const newComplaintsCount = useMemo(
    () => complaints.filter((c) => c.status === "nouveau").length,
    [complaints]
  );

  const threads = useMemo(() => {
    const map = {};
    messages.forEach((m) => {
      const key = m.clientNom || "Inconnu";
      if (!map[key]) map[key] = [];
      map[key].push(m);
    });
    return Object.entries(map)
      .map(([nom, msgs]) => {
        const sorted = [...msgs].sort((a, b) => (a.createdAt || "").localeCompare(b.createdAt || ""));
        return { nom, msgs: sorted, last: sorted[sorted.length - 1] };
      })
      .sort((a, b) => (b.last?.createdAt || "").localeCompare(a.last?.createdAt || ""));
  }, [messages]);
  const unansweredThreadsCount = useMemo(() => {
    const nomsWithUnread = new Set(messages.filter((m) => m.sender === "client" && !m.read).map((m) => m.clientNom));
    return nomsWithUnread.size;
  }, [messages]);
  const activeThread = threads.find((t) => t.nom === activeThreadClient) || null;

  const markStaffMessagesReadHandler = async (nom) => {
    const hasUnread = messages.some((m) => m.clientNom === nom && m.sender === "client" && !m.read);
    if (!hasUnread) return;
    try {
      if (SUPABASE_CONFIGURED) await markStaffMessagesReadRow(nom);
      setMessages((ms) => ms.map((m) => (m.clientNom === nom && m.sender === "client" ? { ...m, read: true } : m)));
    } catch (e) {
      console.error(e);
    }
  };

  const openThreadWithClient = (nom) => {
    setActiveThreadClient(nom);
    setNewMsgClientNom("");
    markStaffMessagesReadHandler(nom);
  };

  const sendAdminReply = async () => {
    if (!adminReplyText.trim() || busyAdminMsg || !activeThreadClient) return;
    setBusyAdminMsg(true);
    const client = clients.find((c) => c.nom === activeThreadClient);
    await sendMessageHandler(client?.id, activeThreadClient, "company", adminReplyText);
    setAdminReplyText("");
    setBusyAdminMsg(false);
  };

  const startNewConversation = () => {
    const nom = newMsgClientNom.trim();
    if (!nom) return;
    const match = clients.find((c) => c.nom.trim().toLowerCase() === nom.toLowerCase());
    openThreadWithClient(match ? match.nom : nom);
  };

  const pendingTicketRequests = useMemo(
    () => ticketRequests.filter((r) => r.status === "pending"),
    [ticketRequests]
  );

  // « À payer » = validée (approved) ET pas encore payée. Une dépense en attente
  // de validation ou rejetée n'est jamais payable.
  const unpaidFuelCount = useMemo(
    () => fuelExpenses.filter((f) => f.status === "a_payer" && f.approvalStatus === "approved").length,
    [fuelExpenses]
  );

  const unpaidPerdiemCount = useMemo(
    () => perdiemExpenses.filter((p) => p.status === "a_payer" && p.approvalStatus === "approved").length,
    [perdiemExpenses]
  );

  const fuelTotalsByTechnicien = useMemo(() => {
    const totals = {};
    fuelExpenses.filter((f) => f.status === "a_payer" && f.approvalStatus === "approved").forEach((f) => {
      totals[f.technicienNom] = (totals[f.technicienNom] || 0) + f.montant;
    });
    return totals;
  }, [fuelExpenses]);

  const lignesTotal = useMemo(() => expenseLines.reduce((s, l) => s + (Number(l.montant) || 0), 0), [expenseLines]);

  const perdiemTotalsByPersonne = useMemo(() => {
    const totals = {};
    perdiemExpenses.filter((p) => p.status === "a_payer" && p.approvalStatus === "approved").forEach((p) => {
      totals[p.personneNom] = (totals[p.personneNom] || 0) + p.montant;
    });
    return totals;
  }, [perdiemExpenses]);

  const otherExpensesTotal = useMemo(() => otherExpenses.reduce((s, o) => s + (Number(o.montant) || 0), 0), [otherExpenses]);

  // ---- Tableau de bord Dépenses (admin principal) ----
  // Toutes les dépenses ramenées à un format commun, groupées par mois.
  // Les lignes récurrentes n'ont pas d'historique complet (seul le dernier
  // mois payé est mémorisé) : elles apparaissent dans le mois où elles ont
  // été réglées, et celles pas encore réglées ce mois-ci comptent en impayé.
  const expensesDashboard = useMemo(() => {
    const entries = [];
    fuelExpenses.forEach((f) => {
      if (!f.createdAt) return;
      entries.push({ month: f.createdAt.slice(0, 7), cat: "Carburant", label: `${f.technicienNom} → ${f.clientNom}`, date: f.createdAt.slice(0, 10), montant: Number(f.montant) || 0, paye: f.status !== "a_payer" });
    });
    perdiemExpenses.forEach((p) => {
      if (!p.createdAt) return;
      entries.push({ month: p.createdAt.slice(0, 7), cat: "Perdiem", label: p.personneNom + (p.note ? ` · ${p.note}` : ""), date: p.createdAt.slice(0, 10), montant: Number(p.montant) || 0, paye: p.status !== "a_payer" });
    });
    otherExpenses.forEach((o) => {
      if (!o.createdAt) return;
      entries.push({ month: o.createdAt.slice(0, 7), cat: "Autres", label: o.description, date: o.createdAt.slice(0, 10), montant: Number(o.montant) || 0, paye: true });
    });
    expenseLines.forEach((l) => {
      if (!l.lastPaidMonth) return;
      entries.push({ month: l.lastPaidMonth, cat: "Lignes", label: l.nom, date: null, montant: Number(l.montant) || 0, paye: true });
    });

    const months = {};
    entries.forEach((e) => {
      const m = months[e.month] || (months[e.month] = { total: 0, paye: 0, impaye: 0, count: 0, cats: {}, items: [] });
      m.total += e.montant;
      m.count += 1;
      if (e.paye) m.paye += e.montant; else m.impaye += e.montant;
      const c = m.cats[e.cat] || (m.cats[e.cat] = { total: 0, count: 0 });
      c.total += e.montant;
      c.count += 1;
      m.items.push(e);
    });
    Object.values(months).forEach((m) => m.items.sort((a, b) => (b.date || "").localeCompare(a.date || "")));

    // Encaissements par mois, pour le solde (encaissé − dépensé).
    const encaissements = {};
    payments.forEach((p) => {
      const m = (p.date || "").slice(0, 7);
      if (m) encaissements[m] = (encaissements[m] || 0) + (Number(p.montant) || 0);
    });

    const currentMonth = new Date().toISOString().slice(0, 7);
    // Lignes récurrentes pas encore réglées ce mois-ci : obligation du mois en cours.
    const lignesARegler = expenseLines.filter((l) => l.lastPaidMonth !== currentMonth).reduce((s, l) => s + (Number(l.montant) || 0), 0);

    const monthKeys = Object.keys(months).sort().reverse();
    return { months, monthKeys, encaissements, currentMonth, lignesARegler };
  }, [fuelExpenses, perdiemExpenses, otherExpenses, expenseLines, payments]);
  const [expenseDashboardMonth, setExpenseDashboardMonth] = useState(null);

  // L'admin "principal" est marqué explicitement (isPrincipal) — avec repli sur le tout premier
  // compte Admin créé pour les installations antérieures à ce marquage.
  const principalAdminId = useMemo(() => {
    const admins = users.filter((u) => u.role === "admin");
    const flagged = admins.find((u) => u.isPrincipal);
    if (flagged) return flagged.id;
    const earliest = [...admins].sort((a, b) => (a.createdAt || "").localeCompare(b.createdAt || ""))[0];
    return earliest?.id || null;
  }, [users]);
  const isPrincipalAdmin = authUser && authUser.id === principalAdminId;
  useEffect(() => {
    if (tab === "notify" && !isPrincipalAdmin) setTab("dashboard");
    if (tab === "historique" && !isPrincipalAdmin) setTab("dashboard");
    if (tab === "bilan" && !isPrincipalAdmin) setTab("dashboard");
    if (tab === "diffusion" && !isPrincipalAdmin) setTab("dashboard");
  }, [tab, isPrincipalAdmin]);
  const canModifyEntry = (createdAt) => isPrincipalAdmin || (createdAt && Date.now() - new Date(createdAt).getTime() < 24 * 60 * 60 * 1000);
  const RENEW_COOLDOWN_MS = 60 * 60 * 1000; // 1h avant de pouvoir réabonner à nouveau (sauf admin principal)
  const canRenewClient = (client) => isPrincipalAdmin || !client.renewedAt || Date.now() - new Date(client.renewedAt).getTime() >= RENEW_COOLDOWN_MS;
  const renewCooldownMinutesLeft = (client) => {
    if (!client.renewedAt) return 0;
    const remaining = RENEW_COOLDOWN_MS - (Date.now() - new Date(client.renewedAt).getTime());
    return Math.max(0, Math.ceil(remaining / 60000));
  };
  const RENEW_GUARD_MS = 24 * 60 * 60 * 1000; // fenêtre d'avertissement double-paiement (après la 1h de blocage)
  // Avertissement 1h-24h : retourne un message de confirmation si le client vient d'être réabonné
  // (entre 1h et 24h), sinon null. Au-delà de 24h ou jamais réabonné => pas d'avertissement.
  const renewGuardMessage = (client) => {
    if (!client.renewedAt) return null;
    const elapsed = Date.now() - new Date(client.renewedAt).getTime();
    if (elapsed < RENEW_COOLDOWN_MS || elapsed >= RENEW_GUARD_MS) return null;
    const d = new Date(client.renewedAt);
    const quand = `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")} à ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    const qui = client.renewedBy ? ` par ${client.renewedBy}` : "";
    return `⚠️ ${client.nom} a déjà été réabonné${qui} le ${quand}.\n\nVeux-tu vraiment refaire l'abonnement ?`;
  };

  const transferPrincipal = async (target) => {
    if (!isPrincipalAdmin || target.id === authUser.id) return;
    if (!window.confirm(`Transférer le rôle d'administrateur principal à "${target.nom}" ? Tu perdras immédiatement ce pouvoir (accès aux codes des autres, réinitialisation).`)) return;
    try {
      if (SUPABASE_CONFIGURED) {
        // Séquencé, jamais en parallèle : on PROMEUT d'abord la cible, puis on
        // rétrograde l'ancien. Si la 2e étape échoue, l'état transitoire "deux
        // principaux" est bénin ; l'ancien ordre parallèle pouvait laisser la
        // base SANS aucun administrateur principal.
        await sbFetch(`wifi_users?id=eq.${target.id}`, { method: "PATCH", body: JSON.stringify({ is_principal: true }) });
        await sbFetch(`wifi_users?id=eq.${authUser.id}`, { method: "PATCH", body: JSON.stringify({ is_principal: false }) });
      }
      setUsers((us) => us.map((u) => {
        if (u.id === authUser.id) return { ...u, isPrincipal: false };
        if (u.id === target.id) return { ...u, isPrincipal: true };
        return u;
      }));
      setAuthUser((au) => (au ? { ...au, isPrincipal: false } : au));
      logActivity("transfer_principal", `Statut d'administrateur principal transféré à "${target.nom}"`);
      showToast(`${target.nom} est maintenant l'administrateur principal.`);
    } catch (e) {
      console.error(e);
      showToast("Erreur de transfert du rôle principal.");
    }
  };

  const unresolvedComplaintsCount = useMemo(
    () => complaints.filter((c) => c.status !== "resolu").length,
    [complaints]
  );

  const clientsToCutToday = useMemo(
    () => enrichedClients.filter((c) => c.jours === 0),
    [enrichedClients]
  );

  // ---------- Caisse GLOBALE : encaissé − dépenses PAYÉES − versé = reste à verser ----------
  // Une seule caisse pour toute l'équipe. On ne déduit que l'argent RÉELLEMENT
  // sorti de la caisse :
  //   - carburant / perdiem : uniquement ceux marqués « payé » (remboursés) ;
  //     tant qu'ils sont « à payer », l'argent est encore dans la caisse.
  //   - autres dépenses : toujours (elles sont immédiates, pas de statut).
  //   - lignes récurrentes (abonnements Internet) : chaque paiement d'une ligne
  //     (CANAL BOX, FIBRE…) EST maintenant déduit de la caisse. ⚠️ Ne PAS saisir
  //     en plus la même dépense en « Autre dépense », sinon double comptage.
  const caisseData = useMemo(() => {
    const totalEncaisse = payments.reduce((s, p) => s + (Number(p.montant) || 0), 0);
    const totalFuel = fuelExpenses.filter((f) => f.status === "paye" && f.approvalStatus === "approved").reduce((s, f) => s + (Number(f.montant) || 0), 0);
    const totalPerdiem = perdiemExpenses.filter((p) => p.status === "paye" && p.approvalStatus === "approved").reduce((s, p) => s + (Number(p.montant) || 0), 0);
    const totalAutres = otherExpenses.filter((o) => o.approvalStatus === "approved").reduce((s, o) => s + (Number(o.montant) || 0), 0);
    const totalLignes = expenseLines.reduce((s, l) => s + (Number(l.totalPaid) || 0), 0); // paiements des lignes Internet : déduits de la caisse
    const totalDepenses = totalFuel + totalPerdiem + totalAutres + totalLignes;
    const totalVerse = versements.reduce((s, v) => s + (Number(v.montant) || 0), 0);
    const resteAVerser = totalEncaisse - totalDepenses - totalVerse;
    return { totalEncaisse, totalFuel, totalPerdiem, totalAutres, totalLignes, totalDepenses, totalVerse, resteAVerser };
  }, [payments, fuelExpenses, perdiemExpenses, otherExpenses, expenseLines, versements]);

  // Dépenses EN ATTENTE de validation par l'admin principal (tous types confondus).
  const pendingApprovals = useMemo(() => {
    const items = [];
    fuelExpenses.forEach((f) => { if (f.approvalStatus === "pending") items.push({ type: "fuel", id: f.id, label: `🚗 ${f.technicienNom || "—"}${f.clientNom ? ` → ${f.clientNom}` : ""}`, montant: f.montant, createdAt: f.createdAt, item: f }); });
    perdiemExpenses.forEach((p) => { if (p.approvalStatus === "pending") items.push({ type: "perdiem", id: p.id, label: `💰 ${p.personneNom}${p.note ? ` · ${p.note}` : ""}`, montant: p.montant, createdAt: p.createdAt, item: p }); });
    otherExpenses.forEach((o) => { if (o.approvalStatus === "pending") items.push({ type: "other", id: o.id, label: `📦 ${o.description}`, montant: o.montant, createdAt: o.createdAt, item: o }); });
    items.sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
    return items;
  }, [fuelExpenses, perdiemExpenses, otherExpenses]);
  const pendingApprovalsCount = pendingApprovals.length;

  const [versementModal, setVersementModal] = useState(null); // { montant, date, remisPar, recuPar, note } | null
  const [busyVersement, setBusyVersement] = useState(false);
  const openVersement = () => setVersementModal({
    montant: "",
    date: new Date().toISOString().slice(0, 10),
    remisPar: authUser?.nom || "",
    recuPar: "",
    note: "",
  });
  const saveVersement = async () => {
    if (busyVersement || !versementModal) return;
    const { montant, date, remisPar, recuPar, note } = versementModal;
    if (!montant || Number(montant) <= 0) return showToast("Le montant doit être supérieur à 0.");
    if (!date) return showToast("La date du versement est requise.");
    setBusyVersement(true);
    const payload = {
      versePar: (remisPar || "").trim() || null,
      verseParId: null,
      montant: Number(montant),
      date,
      recuPar: (recuPar || "").trim() || null,
      note: (note || "").trim() || null,
    };
    try {
      const created = SUPABASE_CONFIGURED ? await insertVersementRow(payload) : { id: uid(), ...payload, createdAt: new Date().toISOString() };
      setVersements((vs) => [created, ...vs]);
      setVersementModal(null);
      showToast("Versement enregistré.");
    } catch (e) {
      console.error(e);
      showToast("Erreur d'enregistrement du versement.");
    } finally {
      setBusyVersement(false);
    }
  };
  const deleteVersement = async (v) => {
    if (typeof window !== "undefined" && !window.confirm(`Supprimer ce versement de ${fmtFCFA(v.montant)} par ${v.versePar || "?"} ?`)) return;
    try {
      if (SUPABASE_CONFIGURED) await deleteVersementRow(v.id);
      setVersements((vs) => vs.filter((x) => x.id !== v.id));
      showToast("Versement supprimé.");
    } catch (e) {
      console.error(e);
      showToast("Erreur de suppression du versement.");
    }
  };

  // Total des dépenses engagées (non rejetées) — sert à empêcher de dépenser plus que l'encaissé.
  const totalDepensesEngagees = useMemo(() => {
    const f = fuelExpenses.filter((x) => x.approvalStatus !== "rejected").reduce((s, x) => s + (Number(x.montant) || 0), 0);
    const p = perdiemExpenses.filter((x) => x.approvalStatus !== "rejected").reduce((s, x) => s + (Number(x.montant) || 0), 0);
    const o = otherExpenses.filter((x) => x.approvalStatus !== "rejected").reduce((s, x) => s + (Number(x.montant) || 0), 0);
    return f + p + o;
  }, [fuelExpenses, perdiemExpenses, otherExpenses]);

  // Compteurs de la PÉRIODE EN COURS = depuis le dernier versement.
  // Paiements = ceux non encore versés ; dépenses payées depuis la date du dernier versement.
  const periodeActuelle = useMemo(() => {
    const dates = versements.map((v) => v.date).filter(Boolean).sort();
    const depuis = dates.length ? dates[dates.length - 1] : null;
    const apres = (d) => !depuis || (String(d || "").slice(0, 10) > depuis);
    const paiements = payments.filter((p) => !p.verse).reduce((s, p) => s + (Number(p.montant) || 0), 0);
    const nbPaiements = payments.filter((p) => !p.verse).length;
    const fuel = fuelExpenses.filter((f) => f.status === "paye" && f.approvalStatus === "approved" && apres(f.createdAt)).reduce((s, f) => s + (Number(f.montant) || 0), 0);
    const perdiem = perdiemExpenses.filter((p) => p.status === "paye" && p.approvalStatus === "approved" && apres(p.createdAt)).reduce((s, p) => s + (Number(p.montant) || 0), 0);
    const autres = otherExpenses.filter((o) => o.approvalStatus === "approved" && apres(o.createdAt)).reduce((s, o) => s + (Number(o.montant) || 0), 0);
    // Paiements de lignes Internet effectués DANS la période (date du dernier paiement après le dernier versement).
    const lignes = expenseLines.filter((l) => l.paidActionAt && apres(l.paidActionAt)).reduce((s, l) => s + (Number(l.montant) || 0), 0);
    const depenses = fuel + perdiem + autres + lignes;
    return { depuis, paiements, nbPaiements, depenses, net: paiements - depenses };
  }, [versements, payments, fuelExpenses, perdiemExpenses, otherExpenses, expenseLines]);

  const [caisseFilter, setCaisseFilter] = useState("periode"); // "periode" (défaut) | "tout"
  const [historiqueSearch, setHistoriqueSearch] = useState("");
  const [drawerOpen, setDrawerOpen] = useState(false); // menu tiroir mobile
  const [openGroup, setOpenGroup] = useState(null); // menu déroulant de groupe (desktop)
  const [exportMenuOpen, setExportMenuOpen] = useState(false); // menu Export (Excel/PDF)
  const [exportPaymentsMenuOpen, setExportPaymentsMenuOpen] = useState(false); // menu Export Paiements (CSV/PDF)

  // Marquer un paiement comme versé / non versé (bascule). Fait descendre le compteur.
  const togglePaymentVerse = async (p) => {
    if (!isPrincipalAdmin) { showToast("Seul l'admin principal peut gérer les versements."); return; }
    const next = !p.verse;
    try {
      if (SUPABASE_CONFIGURED) await setPaymentVerseRow(p.id, next);
      setPayments((ps) => ps.map((x) => (x.id === p.id ? { ...x, verse: next } : x)));
    } catch (e) {
      console.error(e);
      showToast("Erreur de mise à jour.");
    }
  };

  const pendingExpensesTotal = useMemo(() => {
    const fuel = fuelExpenses.filter((f) => f.status === "a_payer" && f.approvalStatus === "approved").reduce((s, f) => s + (Number(f.montant) || 0), 0);
    const perdiem = perdiemExpenses.filter((p) => p.status === "a_payer" && p.approvalStatus === "approved").reduce((s, p) => s + (Number(p.montant) || 0), 0);
    const currentMonth = new Date().toISOString().slice(0, 7);
    const lignes = expenseLines
      .filter((l) => {
        const { statut } = computeStatus(l.dateExp);
        if (statut !== "ATTENTION" && statut !== "EXPIRE") return false; // pas encore en zone d'échéance : pas une dépense pour l'instant
        return l.lastPaidMonth !== currentMonth; // déjà réglée pour ce cycle ?
      })
      .reduce((s, l) => s + (Number(l.montant) || 0), 0);
    return fuel + perdiem + lignes;
  }, [fuelExpenses, perdiemExpenses, expenseLines]);

  const paymentStats = useMemo(() => {
    const now = new Date();
    const curMonthKey = now.getFullYear() + "-" + String(now.getMonth() + 1).padStart(2, "0");
    const total = payments.reduce((s, p) => s + (Number(p.montant) || 0), 0);
    const totalMonth = payments
      .filter((p) => p.date && p.date.startsWith(curMonthKey))
      .reduce((s, p) => s + (Number(p.montant) || 0), 0);
    const count = payments.length;
    const avg = count ? Math.round(total / count) : 0;
    return { total, totalMonth, count, avg };
  }, [payments]);

  const chartData = useMemo(() => {
    const now = new Date();
    const months = [];
    for (let i = 5; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      months.push({
        key: d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0"),
        label: d.toLocaleDateString("fr-FR", { month: "short" }),
      });
    }
    const sums = months.map((m) =>
      payments.filter((p) => p.date && p.date.startsWith(m.key)).reduce((s, p) => s + (Number(p.montant) || 0), 0)
    );
    const max = Math.max(...sums, 1);
    return months.map((m, i) => ({ ...m, sum: sums[i], pct: Math.max(3, Math.round((sums[i] / max) * 100)) }));
  }, [payments]);

  const [dashboardMonth, setDashboardMonth] = useState(null);
  const paymentsDashboard = useMemo(() => {
    const byMonth = {};
    const byMode = {};
    let total = 0;
    payments.forEach((p) => {
      const montant = Number(p.montant) || 0;
      const month = (p.date || "").slice(0, 7);
      if (month) {
        if (!byMonth[month]) byMonth[month] = { total: 0, count: 0 };
        byMonth[month].total += montant;
        byMonth[month].count += 1;
      }
      const mode = p.mode || "Autre";
      if (!byMode[mode]) byMode[mode] = { total: 0, count: 0 };
      byMode[mode].total += montant;
      byMode[mode].count += 1;
      total += montant;
    });
    const months = Object.entries(byMonth).sort((a, b) => b[0].localeCompare(a[0]));
    const modes = Object.entries(byMode).sort((a, b) => b[1].total - a[1].total);
    const currentMonthKey = new Date().toISOString().slice(0, 7);
    const thisMonth = byMonth[currentMonthKey]?.total || 0;
    return { total, count: payments.length, months, modes, thisMonth, avg: payments.length ? Math.round(total / payments.length) : 0 };
  }, [payments]);

  const visiblePayments = useMemo(() => {
    let rows = payments;
    if (modeFilter !== "ALL") rows = rows.filter((p) => p.mode === modeFilter);
    if (paySearch.trim()) {
      const t = paySearch.trim().toLowerCase();
      rows = rows.filter(
        (p) => (p.clientNom || "").toLowerCase().includes(t) || (p.note || "").toLowerCase().includes(t)
      );
    }
    rows = [...rows].sort((a, b) => {
      let av = a[sortKeyP], bv = b[sortKeyP];
      if (sortKeyP === "montant") {
        av = Number(av) || 0;
        bv = Number(bv) || 0;
      } else {
        av = (av || "").toString().toLowerCase();
        bv = (bv || "").toString().toLowerCase();
      }
      if (av < bv) return -1 * sortDirP;
      if (av > bv) return 1 * sortDirP;
      return 0;
    });
    return rows;
  }, [payments, modeFilter, paySearch, sortKeyP, sortDirP]);

  // ---------- Client CRUD ----------
  const findClientByName = (nom) => {
    const t = (nom || "").trim().toLowerCase();
    return clients.find((c) => c.nom.trim().toLowerCase() === t) || null;
  };

  const openAddClient = () => setClientModal({ editingId: null, nom: "", offre: "", offreVitesse: "", offrePrix: "", telephone: "", serveur: "", pppoeLogin: "", dateExp: computeRenewedExpiration(null), accessCode: "", latitude: null, longitude: null });
  const openEditClient = (c) => {
    const o = splitOffre(c.offre || "");
    setClientModal({ editingId: c.id, nom: c.nom, offre: c.offre || "", offreVitesse: o.vitesse, offrePrix: o.prix, telephone: c.telephone || "", serveur: c.serveur || "", pppoeLogin: c.pppoeLogin || "", dateExp: c.dateExp || computeRenewedExpiration(null), accessCode: c.accessCode || computeClientCode(c.nom, c.telephone || ""), latitude: c.latitude ?? null, longitude: c.longitude ?? null, previousDateExp: c.previousDateExp || null, renewedAt: c.renewedAt || null });
  };
  const closeClientModal = () => setClientModal(null);

  const saveClientModal = async () => {
    if (busySaveClient) return;
    const { editingId, nom, offreVitesse, offrePrix, telephone, serveur, pppoeLogin, dateExp, accessCode, latitude, longitude } = clientModal;
    const offre = joinOffre(offreVitesse, offrePrix);
    if (editingId && !isPrincipalAdmin) return showToast("Seul l'administrateur principal peut modifier un client.");
    if (!nom.trim()) return showToast("Le nom du client est requis.");
    // Le nom du client sert de clé de cloisonnement (chaque client ne voit que
    // ses lignes, filtrées par son nom). Deux clients de même nom verraient
    // donc les données l'un de l'autre : on impose des noms uniques.
    const nomNormalise = nom.trim().toLowerCase();
    if (clients.some((c) => c.id !== editingId && (c.nom || "").trim().toLowerCase() === nomNormalise)) {
      return showToast("Un client porte déjà ce nom. Ajoute un détail distinctif (ex. « Jean K. ») — l'accès de chaque client est cloisonné par son nom.");
    }
    setBusySaveClient(true);
    const payload = { nom: nom.trim(), offre: offre.trim(), telephone: telephone.trim(), serveur: (serveur || "").trim(), pppoeLogin: (pppoeLogin || "").trim(), dateExp: dateExp || null, accessCode: (accessCode || "").trim().toUpperCase(), latitude: latitude ?? null, longitude: longitude ?? null, previousDateExp: clientModal.previousDateExp || null, renewedAt: clientModal.renewedAt || null };

    // Le code d'accès doit être UNIQUE : deux clients avec le même code
    // pourraient se connecter dans l'espace l'un de l'autre (le cas se produit
    // dès que deux clients ont les mêmes 4 derniers chiffres de téléphone et
    // les mêmes 2 premières lettres du nom, ou pas de téléphone). En cas de
    // collision, on ajoute des caractères jusqu'à obtenir un code libre.
    const codeSaisi = payload.accessCode;
    const codesExistants = new Set(clients.filter((c) => c.id !== editingId).map((c) => (c.accessCode || "").trim().toUpperCase()));
    if (payload.accessCode) {
      const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
      while (codesExistants.has(payload.accessCode)) {
        payload.accessCode += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
      }
    }
    const codeAjuste = payload.accessCode !== codeSaisi;

    try {
      if (editingId) {
        if (SUPABASE_CONFIGURED) await updateClientRow(editingId, payload);
        setClients((cs) => cs.map((c) => (c.id === editingId ? { ...c, ...payload } : c)));
        showToast(codeAjuste ? `Client mis à jour · code d'accès ajusté pour rester unique : ${payload.accessCode}` : "Client mis à jour.");
      } else {
        const created = SUPABASE_CONFIGURED ? await insertClientRow(payload) : { id: uid(), ...payload };
        setClients((cs) => [...cs, created]);
        showToast(codeAjuste ? `Client ajouté · code d'accès ajusté pour rester unique : ${payload.accessCode}` : "Client ajouté.");
        if (normalizePhone(created.telephone)) {
          sendWelcomeWhatsApp(created);
        } else {
          showToast("Ajoute un numéro WhatsApp pour envoyer le message de bienvenue.");
        }
      }
      closeClientModal();
    } catch (e) {
      console.error(e);
      showToast("Erreur d'enregistrement Supabase.");
    } finally {
      setBusySaveClient(false);
    }
  };

  // Note la date du dernier rappel WhatsApp envoyé à un client. Le client sort
  // alors du compteur « à relancer » pour la journée (il y reviendra demain
  // s'il n'a pas encore renouvelé). PATCH minimal : ne touche que relance_le.
  const marquerRelance = async (c) => {
    const t = todayMidnight();
    const pad = (n) => String(n).padStart(2, "0");
    const jour = `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`;
    if (c.relanceLe === jour) return; // déjà noté aujourd'hui
    try {
      if (SUPABASE_CONFIGURED) await sbFetch(`wifi_clients?id=eq.${c.id}`, { method: "PATCH", body: JSON.stringify({ relance_le: jour }) });
      setClients((cs) => cs.map((x) => (x.id === c.id ? { ...x, relanceLe: jour } : x)));
    } catch (e) {
      console.error("Enregistrement du rappel échoué:", e);
    }
  };


  // Met un message en file d'attente (wifi_outbox) pour UN client. L'envoi part
  // automatiquement côté serveur via l'API WhatsApp officielle (crons).
  const envoyerViaRobot = async ({ telephone, nom, message, contexte, pdfBase64, pdfNom }) => {
    const phone = normalizePhone(telephone);
    if (!phone) { showToast("Aucun numéro WhatsApp — message non envoyé."); return { ok: false }; }
    if (!SUPABASE_CONFIGURED) { showToast("Mode démo : le message serait envoyé automatiquement."); return { ok: false }; }
    try {
      const corps = { telephone: phone, nom: nom || null, message, contexte: contexte || null, cree_par: authUser?.nom || null };
      // Reçu PDF à joindre (réabonnement) : envoyé en pièce jointe.
      if (pdfBase64) { corps.pdf_base64 = pdfBase64; corps.pdf_nom = pdfNom || "recu.pdf"; }
      const inserted = await sbFetch("wifi_outbox", {
        method: "POST",
        body: JSON.stringify(corps),
      });
      const outboxId = inserted && inserted[0] && inserted[0].id;
      return { ok: true, outboxId, phone, message };
    } catch (e) {
      console.error(e);
      showToast("Erreur : le message n'a pas pu être mis en file.");
      return { ok: false };
    }
  };

  // Confirmation AVANT envoi : montre un aperçu du message et demande Envoyer/Annuler.
  // Utilisé par tous les envois qui, avant, ouvraient WhatsApp (relance, bonus,
  // bienvenue, réabonnement) et sont maintenant automatiques.
  const demanderEnvoiWhatsApp = (opts) => {
    if (!normalizePhone(opts.telephone)) { showToast("Aucun numéro WhatsApp pour ce client."); return; }
    setConfirmWaModal(opts);
  };
  const confirmerEtEnvoyer = async () => {
    const m = confirmWaModal;
    setConfirmWaModal(null);
    if (!m) return;
    const res = await envoyerViaRobot({ telephone: m.telephone, nom: m.nom, message: m.message, contexte: m.contexte, pdfBase64: m.pdfBase64, pdfNom: m.pdfNom });
    if (res.ok) {
      if (m.onAfter) m.onAfter();
      // Envoi automatique côté serveur via l'API WhatsApp officielle.
      showToast(`${m.nom} sera notifié automatiquement par WhatsApp.`);
    }
  };

  const sendWhatsApp = async (c) => {
    const phone = normalizePhone(c.telephone);
    if (!phone) {
      showToast("Ajoute d'abord le numéro WhatsApp de ce client.");
      openEditClient(c);
      return;
    }
    const msg = buildWaMessage(c);
    const res = await envoyerViaRobot({ telephone: phone, nom: c.nom, message: msg, contexte: "relance" });
    if (res.ok) {
      // On mémorise que le rappel de ce client est parti aujourd'hui.
      marquerRelance(c);
      showToast(`Relance envoyée à ${c.nom} — le client sera notifié automatiquement.`);
    }
  };

  const applyBonus = async (client, unit, amountRaw) => {
    const n = Number(amountRaw);
    if (!n || n <= 0) {
      showToast("Indique un nombre valide.");
      return;
    }
    const newDateExp = computeBonusExpiration(client.dateExp, n, unit);
    const updated = { ...client, dateExp: newDateExp };
    try {
      if (SUPABASE_CONFIGURED) await updateClientRow(client.id, updated);
      setClients((cs) => cs.map((c) => (c.id === client.id ? updated : c)));
      setRowActionsClient(updated);
      // Trace le bonus (jours offerts) pour le compteur du Bilan — ne touche PAS la caisse.
      const joursOfferts = n * (unit === "jour" ? 1 : unit === "semaine" ? 7 : 30);
      if (SUPABASE_CONFIGURED) {
        try {
          const dateJour = new Date().toISOString().slice(0, 10);
          const ins = await sbFetch("wifi_bonus", { method: "POST", body: JSON.stringify({ client_nom: client.nom, client_id: client.id, jours: joursOfferts, quantite: n, unite: unit, date: dateJour, par: authUser?.nom || null }) });
          if (ins && ins[0]) setBonuses((bs) => [{ id: ins[0].id, clientNom: client.nom, jours: joursOfferts, quantite: n, unite: unit, date: dateJour, par: authUser?.nom || null }, ...bs]);
        } catch (e) { console.error(e); }
      }
      const unitLabel = unit === "jour" ? (n > 1 ? "jours" : "jour") : unit === "semaine" ? (n > 1 ? "semaines" : "semaine") : (n > 1 ? "mois" : "mois");
      showToast(`Bonus de ${n} ${unitLabel} appliqué — nouvelle échéance le ${fmtDate(newDateExp)}.`);
      const phone = normalizePhone(client.telephone);
      if (phone) {
        const msg = `${greeting()} ${client.nom}\n\nBonne nouvelle ! Tu as reçu ${n} ${unitLabel} de bonus de la part de APESPOT WI-FI. 🎁\n\nTa nouvelle échéance : ${fmtDate(newDateExp)}.\n\nClick sur :\n\nhttps://apespot-wifi.vercel.app\n\nVas sur *client*\n\nTON CODE : ${client.accessCode || "(demande ton code à APESPOT WI-FI)"}\n\nAccède à ton espace pour payer ou soumettre une réclamation`;
        demanderEnvoiWhatsApp({ titre: "Prévenir le client du bonus ?", nom: client.nom, telephone: phone, message: msg, contexte: "bonus" });
      } else {
        showToast("Aucun numéro WhatsApp enregistré — le bonus est appliqué mais le client n'a pas été prévenu.");
      }
      setBonusStep(null);
      setBonusAmount("");
    } catch (e) {
      console.error(e);
      showToast("Erreur d'application du bonus.");
    }
  };

  // Aperçu identique au modèle officiel "activation_abonnements" réellement
  // envoyé par WhatsApp (le code est inclus dans la phrase, pas étiqueté "CODE").
  const buildWelcomeMessage = (c) => {
    const code = c.accessCode || "(ton code sera communiqué par APESPOT WI-FI)";
    return [
      `Bonjour ${c.nom}`,
      ``,
      `Votre abonnement WiFi APESPOT est activé.`,
      `debit : ${c.offre || "—"}`,
      `Valable jusqu'au : ${fmtDate(c.dateExp)}`,
      ``,
      `Vous pouvez gérer votre abonnement via https://apespot-wifi.vercel.app`,
      `avec ${code} dans l'espace CLIENT`,
    ].join("\n");
  };

  const sendWelcomeWhatsApp = (c) => {
    const phone = normalizePhone(c.telephone);
    if (!phone) return;
    demanderEnvoiWhatsApp({ titre: "Envoyer le message de bienvenue ?", nom: c.nom, telephone: phone, message: buildWelcomeMessage(c), contexte: "bienvenue" });
  };

  // Message de confirmation envoyé automatiquement au client lors d'un réabonnement.
  const buildRenewMessage = (c, newExp) => {
    const codeLine = c.accessCode ? `TON CODE : ${c.accessCode}` : "(demande ton code à APESPOT WI-FI)";
    return [
      `${greeting()} ${c.nom}`,
      ``,
      `Votre abonnement WiFi APESPOT a été *réactivé* ✅`,
      `Il est valable jusqu'au *${fmtDate(newExp)}*.`,
      ``,
      `Merci de votre confiance !`,
      ``,
      `Accède à ton espace : https://apespot-wifi.vercel.app`,
      codeLine,
    ].join("\n");
  };

  const renewClientSubscription = async (client) => {
    if (!canRenewClient(client)) {
      showToast(`Attends encore ${renewCooldownMinutesLeft(client)} min avant de réabonner à nouveau, ou contacte l'administrateur principal.`);
      return null;
    }
    const previousDateExp = client.dateExp || null;
    const newDateExp = computeRenewedExpiration(client.dateExp);
    const renewedAt = new Date().toISOString();
    const updated = { ...client, dateExp: newDateExp, previousDateExp, renewedAt, renewedBy: authUser?.nom || null };
    try {
      if (SUPABASE_CONFIGURED) await updateClientRow(client.id, updated);
      setClients((cs) => cs.map((c) => (c.id === client.id ? updated : c)));
      showToast(`"${client.nom}" réabonné — nouvelle échéance le ${fmtDate(newDateExp)}.`);
      return updated;
    } catch (e) {
      console.error(e);
      showToast("Erreur de mise à jour.");
      return null;
    }
  };

  const undoClientRenewal = async (client) => {
    if (!isPrincipalAdmin) {
      showToast("Seul l'administrateur principal peut annuler un paiement.");
      return null;
    }
    if (client.renewedAt && Date.now() - new Date(client.renewedAt).getTime() > UNDO_PAYMENT_WINDOW_MS) {
      showToast("Délai d'annulation dépassé (72h). Modifie la date manuellement si besoin.");
      return null;
    }
    if (!window.confirm(`Annuler le réabonnement de "${client.nom}" ? L'échéance reviendra au ${fmtDate(client.previousDateExp)}.`)) return null;
    const restored = { ...client, dateExp: client.previousDateExp, previousDateExp: null, renewedAt: null };
    try {
      if (SUPABASE_CONFIGURED) await updateClientRow(client.id, restored);
      setClients((cs) => cs.map((c) => (c.id === client.id ? restored : c)));
      logActivity("undo_renewal", `Réabonnement de "${client.nom}" annulé`);
      showToast(`Réabonnement annulé pour "${client.nom}".`);
      return restored;
    } catch (e) {
      console.error(e);
      showToast("Erreur d'annulation.");
      return null;
    }
  };

  const deleteClient = (c) => {
    if (!isPrincipalAdmin) {
      showToast("Seul l'administrateur principal peut supprimer un client.");
      return;
    }
    const code = String(Math.floor(1000 + Math.random() * 9000));
    setDeleteClientModal({ client: c, code, input: "" });
  };

  const confirmDeleteClient = async () => {
    if (!deleteClientModal) return;
    const c = deleteClientModal.client;
    const nomKey = c.nom.trim().toLowerCase();
    try {
      // Supprime d'abord les PDF de tickets encore stockés pour ce client (sinon ils resteraient orphelins).
      const clientTicketRequests = ticketRequests.filter(
        (r) => r.clientId === c.id || (r.clientNom || "").trim().toLowerCase() === nomKey
      );
      for (const r of clientTicketRequests) {
        if (SUPABASE_CONFIGURED && r.filePath) {
          await sbStorageDelete(r.filePath).catch(() => {});
        }
      }

      if (SUPABASE_CONFIGURED) {
        const nomEnc = encodeURIComponent(c.nom);
        await Promise.all([
          deleteClientRow(c.id), // les messages / réclamations / demandes liées via client_id sont supprimées en cascade
          sbFetch(`wifi_payments?client_nom=eq.${nomEnc}`, { method: "DELETE" }),
        ]);
      }

      setClients((cs) => cs.filter((x) => x.id !== c.id));
      setPayments((ps) => ps.filter((p) => (p.clientNom || "").trim().toLowerCase() !== nomKey));
      setMessages((ms) => ms.filter((m) => (m.clientNom || "").trim().toLowerCase() !== nomKey));
      setComplaints((cps) => cps.filter((cp) => (cp.clientNom || "").trim().toLowerCase() !== nomKey));
      setPaymentRequests((rs) => rs.filter((r) => (r.clientNom || "").trim().toLowerCase() !== nomKey));
      setTicketRequests((rs) => rs.filter((r) => (r.clientNom || "").trim().toLowerCase() !== nomKey));

      setDeleteClientModal(null);
      logActivity("delete_client", `Client "${c.nom}" supprimé (avec tout son historique)`);
      showToast("Client et tout son historique supprimés.");
    } catch (e) {
      console.error(e);
      showToast("Erreur de suppression Supabase.");
    }
  };

  // ---------- Payment CRUD ----------
  const openAddPayment = () =>
    setPaymentModal({
      editingId: null,
      clientNom: "",
      montant: "",
      mode: "Cash",
      date: new Date().toISOString().slice(0, 10),
      newExpiration: "",
      note: "",
    });
  const openEditPayment = (p) =>
    setPaymentModal({
      editingId: p.id,
      clientNom: p.clientNom || "",
      montant: p.montant || "",
      mode: p.mode || "Cash",
      date: p.date || "",
      newExpiration: p.newExpiration || "",
      note: p.note || "",
    });
  const closePaymentModal = () => { setPaymentModal(null); setPendingRequestId(null); };

  const onPaymentClientNameChange = (nom) => {
    setPaymentModal((pm) => {
      if (!pm) return pm;
      const c = findClientByName(nom);
      return { ...pm, clientNom: nom, newExpiration: c ? computeRenewedExpiration(c.dateExp) : pm.newExpiration };
    });
  };

  // Génère automatiquement un reçu PDF pour un paiement et le met à disposition du client.
  const savePaymentModal = async () => {
    if (busySavePayment) return;
    const { editingId, clientNom, montant, mode, date, newExpiration, note, _fromRenewal, _created, _prolonged } = paymentModal;
    if (!clientNom.trim()) return showToast("Le nom du client est requis.");
    if (!montant || Number(montant) <= 0) return showToast("Le montant doit être supérieur à 0.");
    if (!date) return showToast("La date du paiement est requise.");
    setBusySavePayment(true);

    const original = editingId ? payments.find((p) => p.id === editingId) : null;
    // Traçabilité : si réabonnement via la fiche sans note saisie, on note
    // automatiquement qui l'a fait (le robot note déjà « via WhatsApp par … »).
    let noteFinale = note.trim();
    if (!editingId && _fromRenewal && !noteFinale && authUser?.nom) {
      noteFinale = `Réabonnement via la fiche client par ${authUser.nom}`;
    }
    const payload = {
      clientNom: clientNom.trim(),
      montant: Number(montant),
      mode,
      date,
      newExpiration: newExpiration || null,
      note: noteFinale,
      receiptPath: original?.receiptPath || null,
      receiptName: original?.receiptName || null,
      // Qui encaisse (pour la traçabilité + le message à l'équipe envoyé par le robot
      // via alertes-equipe.js, qui exclut cet auteur des destinataires).
      encaissePar: editingId ? (original?.encaissePar || null) : (authUser?.nom || null),
    };

    try {
      // Idempotence : si le paiement a déjà été créé lors d'une tentative
      // précédente (échec à une étape suivante), on ne le ré-insère pas —
      // évite les doublons comptables quand l'admin re-clique "Enregistrer".
      let created = _created || null;
      if (editingId) {
        if (SUPABASE_CONFIGURED) await updatePaymentRow(editingId, payload);
        setPayments((ps) => ps.map((p) => (p.id === editingId ? { ...p, ...payload } : p)));
        showToast("Paiement mis à jour.");
      } else if (!created) {
        created = SUPABASE_CONFIGURED ? await insertPaymentRow(payload) : { id: uid(), ...payload };
        setPayments((ps) => [created, ...ps]);
        setPaymentModal((pm) => (pm ? { ...pm, _created: created } : pm));
        showToast("Paiement enregistré.");
        // Le reçu n'est plus stocké : il est généré à la demande lors du
        // téléchargement (rien n'occupe le stockage Supabase).
      }

      // Prolongation de l'abonnement : UNIQUEMENT à l'enregistrement d'un
      // nouveau paiement (jamais en édition — sinon corriger un vieux paiement
      // ferait régresser l'échéance actuelle du client), et une seule fois.
      // On mémorise la date précédente + l'horodatage pour que l'annulation
      // sous 72h et le délai anti-double-réabonnement fonctionnent.
      if (!editingId && newExpiration && !_prolonged) {
        const c = findClientByName(clientNom);
        if (c) {
          const updated = { ...c, dateExp: newExpiration, previousDateExp: c.dateExp || null, renewedAt: new Date().toISOString(), renewedBy: authUser?.nom || null };
          if (SUPABASE_CONFIGURED) await updateClientRow(c.id, updated);
          setClients((cs) => cs.map((x) => (x.id === c.id ? updated : x)));
          setPaymentModal((pm) => (pm ? { ...pm, _prolonged: true } : pm));
          if (_fromRenewal) setRowActionsClient((rc) => (rc && rc.id === c.id ? updated : rc));
          showToast(_fromRenewal ? `"${c.nom}" réabonné · échéance ${fmtDate(newExpiration)}.` : "Paiement enregistré · abonnement WiFi prolongé.");
          // Proposer de prévenir le client (confirmation avant envoi). On joint
          // le reçu PDF, comme pour une réactivation pilotée par WhatsApp.
          if (normalizePhone(c.telephone)) {
            let pdfBase64 = null, pdfNom = null;
            try {
              const recuPayment = { clientNom: payload.clientNom, montant: payload.montant, mode: payload.mode, date: payload.date, newExpiration, note: payload.note, id: created?.id };
              pdfBase64 = await generateReceiptBase64(recuPayment);
              pdfNom = receiptFileName(recuPayment);
            } catch (e) { console.error("Reçu PDF non généré :", e); }
            demanderEnvoiWhatsApp({ titre: `Prévenir ${c.nom} du réabonnement ?`, nom: c.nom, telephone: c.telephone, message: buildRenewMessage(c, newExpiration), contexte: "reabo", pdfBase64, pdfNom });
          }
        } else {
          showToast("Paiement enregistré · client introuvable dans la liste WiFi.");
        }
      }

      // Résout les demandes de paiement EN ATTENTE du client concerné :
      //  - celle explicitement acceptée via « Accepter » (pendingRequestId) ;
      //  - ET, si l'admin a réabonné depuis la fiche client sans passer par
      //    « Accepter », toute demande en attente de ce client — évite une
      //    demande orpheline qui resterait « à valider » alors que le client a
      //    déjà été réabonné (le paiement, lui, n'est enregistré qu'une fois).
      const demandesResolues = [];
      const ajouterDemande = (r) => { if (r && !demandesResolues.some((x) => x.id === r.id)) demandesResolues.push(r); };
      if (pendingRequestId) ajouterDemande(paymentRequests.find((r) => r.id === pendingRequestId));
      if (!editingId && clientNom) {
        const cible = clientNom.trim().toLowerCase();
        paymentRequests.forEach((r) => {
          if (r.status === "pending" && (r.clientNom || "").trim().toLowerCase() === cible) ajouterDemande(r);
        });
      }
      for (const r of demandesResolues) {
        if (SUPABASE_CONFIGURED) await updatePaymentRequestRow(r.id, { status: "accepted" });
        setPaymentRequests((rs) => rs.map((x) => (x.id === r.id ? { ...x, status: "accepted" } : x)));
      }
      // Information NON bloquante : si le montant déclaré par le client dans sa
      // demande diffère du montant réellement enregistré (ex. réabonnement via la
      // fiche avec un autre montant), on prévient — sans rien bloquer.
      const ecartDemande = demandesResolues.find((r) => Number(r.montant) !== Number(montant));
      if (ecartDemande) {
        showToast(`ℹ️ Demande de ${clientNom.trim()} : ${fmtFCFA(ecartDemande.montant)} déclarés · ${fmtFCFA(Number(montant))} enregistrés. Validée quand même.`);
      }

      closePaymentModal();
    } catch (e) {
      console.error(e);
      showToast("Erreur d'enregistrement — vérifie ta connexion, puis reclique : le paiement ne sera pas dupliqué.");
    } finally {
      setBusySavePayment(false);
    }
  };

  // Téléchargement du reçu par l'admin : utilise le reçu déjà stocké s'il
  // Le reçu est GÉNÉRÉ à la demande à partir des données du paiement — rien
  // n'est stocké sur Supabase (le stockage ne se remplit donc jamais).
  const downloadPaymentReceipt = async (p) => {
    try {
      const blob = await generateReceiptPDF(p);
      const how = await deliverPdf(blob, receiptFileName(p), `Reçu ${p.clientNom || ""}`.trim());
      if (how === "shared") showToast("Reçu prêt — choisis où l'enregistrer ou l'envoyer.");
      else if (how === "downloaded") showToast("Reçu téléchargé (dossier Téléchargements).");
    } catch (e) {
      console.error(e);
      showToast("Impossible de générer le reçu.");
    }
  };

  const deletePayment = async (p) => {
    if (window.confirm(`Supprimer le paiement de "${p.clientNom}" (${fmtFCFA(p.montant)}) ?`)) {
      try {
        if (SUPABASE_CONFIGURED) await deletePaymentRow(p.id);
        setPayments((ps) => ps.filter((x) => x.id !== p.id));
        showToast("Paiement supprimé.");
      } catch (e) {
        console.error(e);
        showToast("Erreur de suppression Supabase.");
      }
    }
  };

  const toggleSort = (key) => {
    if (sortKey === key) setSortDir((d) => d * -1);
    else {
      setSortKey(key);
      setSortDir(1);
    }
  };
  const toggleSortP = (key) => {
    if (sortKeyP === key) setSortDirP((d) => d * -1);
    else {
      setSortKeyP(key);
      setSortDirP(1);
    }
  };

  const jourClass = (jours, statut) => {
    if (statut === "NA") return "na";
    if (jours < 0) return "neg";
    if (jours < 5) return "mid";
    return "pos";
  };

  const MODE_LABELS = ["Cash", "Mix by Yas", "Flooz", "Virement", "Autre"];

  const bilanData = useMemo(() => {
    const monthPayments = payments.filter((p) => p.date && p.date.startsWith(bilanMonth));
    const total = monthPayments.reduce((s, p) => s + (Number(p.montant) || 0), 0);
    const count = monthPayments.length;
    const avg = count ? Math.round(total / count) : 0;
    const byMode = MODE_LABELS.map((mode) => {
      const rows = monthPayments.filter((p) => (p.mode || "Autre") === mode);
      const sum = rows.reduce((s, p) => s + (Number(p.montant) || 0), 0);
      return { mode, sum, count: rows.length };
    }).filter((r) => r.count > 0);
    const sorted = [...monthPayments].sort((a, b) => (a.date || "").localeCompare(b.date || ""));
    const nbExpire = enrichedClients.filter((c) => c.statut === "EXPIRE").length;
    const nbAttention = enrichedClients.filter((c) => c.statut === "ATTENTION").length;
    const nbOk = enrichedClients.filter((c) => c.statut === "OK").length;
    const monthFuelExpenses = fuelExpenses.filter((f) => f.createdAt && f.createdAt.startsWith(bilanMonth) && f.approvalStatus === "approved");
    const fuelTotal = monthFuelExpenses.reduce((s, f) => s + (Number(f.montant) || 0), 0);
    // Lignes = charge récurrente réglée mois par mois : on ne déduit du bilan
    // d'un mois QUE les lignes réellement réglées ce mois-là (lastPaidMonth),
    // exactement comme le tableau de bord Dépenses. Avant : on déduisait le
    // total de TOUTES les lignes de CHAQUE mois — ce qui faussait le bénéfice
    // net (lignes déduites sur des mois passés où elles n'existaient pas encore,
    // ou des mois où elles n'ont pas été réglées).
    const monthLignes = expenseLines.filter((l) => l.lastPaidMonth === bilanMonth);
    const lignesMonthTotal = monthLignes.reduce((s, l) => s + (Number(l.montant) || 0), 0);
    const monthPerdiem = perdiemExpenses.filter((p) => p.createdAt && p.createdAt.startsWith(bilanMonth) && p.approvalStatus === "approved");
    const perdiemMonthTotal = monthPerdiem.reduce((s, p) => s + (Number(p.montant) || 0), 0);
    const monthOtherExpenses = otherExpenses.filter((o) => o.createdAt && o.createdAt.startsWith(bilanMonth) && o.approvalStatus === "approved");
    const autresMonthTotal = monthOtherExpenses.reduce((s, o) => s + (Number(o.montant) || 0), 0);
    const netBenefit = total - fuelTotal - lignesMonthTotal - perdiemMonthTotal - autresMonthTotal;
    return {
      total, count, avg, byMode, sorted, nbExpire, nbAttention, nbOk,
      fuelTotal, fuelCount: monthFuelExpenses.length,
      lignesMonthTotal, lignesCount: monthLignes.length,
      perdiemMonthTotal, perdiemCount: monthPerdiem.length,
      autresMonthTotal, autresCount: monthOtherExpenses.length,
      netBenefit,
    };
  }, [payments, bilanMonth, enrichedClients, fuelExpenses, expenseLines, perdiemExpenses, otherExpenses]);

  const bilanMonthLabel = useMemo(() => {
    const [y, m] = bilanMonth.split("-").map(Number);
    return new Date(y, m - 1, 1).toLocaleDateString("fr-FR", { month: "long", year: "numeric" });
  }, [bilanMonth]);

  const openBilan = () => setBilanOpen(true);
  const closeBilan = () => setBilanOpen(false);

  // ---------- Onglet BILAN COMPLET ----------
  // Mois disponibles pour le sélecteur (d'après les dates de paiement) + mois courant.
  const bilanMoisDispo = useMemo(() => {
    const set = new Set();
    payments.forEach((p) => { if (p.date) set.add(String(p.date).slice(0, 7)); });
    set.add(new Date().toISOString().slice(0, 7));
    return [...set].sort().reverse();
  }, [payments]);
  const moisLabel = (m) => {
    const [y, mm] = m.split("-").map(Number);
    return new Date(y, mm - 1, 1).toLocaleDateString("fr-FR", { month: "long", year: "numeric" });
  };

  // Calcule TOUT le bilan pour la portée choisie (période de caisse en cours, ou un mois).
  const bilanComplet = useMemo(() => {
    const courante = bilanScope === "courante";
    const depuis = periodeActuelle.depuis; // date du dernier versement, ou null
    const mois = bilanMois;
    const apresDepuis = (d) => !depuis || (String(d || "").slice(0, 10) > depuis);
    const dansMois = (d) => String(d || "").startsWith(mois);
    const inScope = (d) => (courante ? apresDepuis(d) : dansMois(d));

    // --- Paiements de la portée ---
    const paiementsList = courante ? payments.filter((p) => !p.verse) : payments.filter((p) => dansMois(p.date));
    const paiements = [...paiementsList].sort((a, b) => (a.date || "").localeCompare(b.date || ""));
    const recettes = paiementsList.reduce((s, p) => s + (Number(p.montant) || 0), 0);
    const nbPaiements = paiementsList.length;
    const panierMoyen = nbPaiements ? Math.round(recettes / nbPaiements) : 0;
    const byMode = MODE_LABELS.map((mode) => {
      const rows = paiementsList.filter((p) => (p.mode || "Autre") === mode);
      return { mode, count: rows.length, sum: rows.reduce((s, p) => s + (Number(p.montant) || 0), 0) };
    }).filter((r) => r.count > 0);

    // --- Dépenses détaillées de la portée ---
    const sum = (arr) => arr.reduce((s, x) => s + (Number(x.montant) || 0), 0);
    // Libellés SANS emoji ni « → » : la police du PDF ne les affiche pas (charabia).
    // L'icône est ajoutée seulement à l'écran via le champ `cat`.
    const fuelList = fuelExpenses.filter((f) => f.approvalStatus === "approved" && f.status === "paye" && inScope(f.createdAt))
      .map((f) => ({ cat: "fuel", label: `${f.technicienNom || "Technicien"}${f.clientNom ? ` -> ${f.clientNom}` : ""}`, montant: Number(f.montant) || 0, date: (f.createdAt || "").slice(0, 10) }));
    const perdiemList = perdiemExpenses.filter((p) => p.approvalStatus === "approved" && p.status === "paye" && inScope(p.createdAt))
      .map((p) => ({ cat: "perdiem", label: `${p.personneNom || "-"}${p.note ? ` · ${p.note}` : ""}`, montant: Number(p.montant) || 0, date: (p.createdAt || "").slice(0, 10) }));
    const autresList = otherExpenses.filter((o) => o.approvalStatus === "approved" && inScope(o.createdAt))
      .map((o) => ({ cat: "autres", label: `${o.description || "Autre dépense"}`, montant: Number(o.montant) || 0, date: (o.createdAt || "").slice(0, 10) }));
    const lignesList = (courante
      ? expenseLines.filter((l) => l.paidActionAt && apresDepuis(l.paidActionAt)).map((l) => ({ cat: "lignes", label: `${l.nom}${l.note ? " - " + l.note : ""}`, montant: Number(l.montant) || 0, date: (l.paidActionAt || "").slice(0, 10) }))
      : expenseLines.filter((l) => l.lastPaidMonth === mois).map((l) => ({ cat: "lignes", label: `${l.nom}${l.note ? " - " + l.note : ""}`, montant: Number(l.montant) || 0, date: l.lastPaidMonth })));
    const fuelTotal = sum(fuelList), perdiemTotal = sum(perdiemList), autresTotal = sum(autresList), lignesTotal = sum(lignesList);
    const depensesTotal = fuelTotal + perdiemTotal + autresTotal + lignesTotal;
    const depensesDetail = [...fuelList, ...perdiemList, ...lignesList, ...autresList].sort((a, b) => (b.date || "").localeCompare(a.date || ""));

    // --- Rentabilité ---
    const benefice = recettes - depensesTotal;
    const marge = recettes > 0 ? Math.round((benefice / recettes) * 100) : 0;

    // --- Clients (photo actuelle) ---
    const nbExpire = enrichedClients.filter((c) => c.statut === "EXPIRE").length;
    const nbAttention = enrichedClients.filter((c) => c.statut === "ATTENTION").length;
    const nbOk = enrichedClients.filter((c) => c.statut === "OK").length;
    const expiredList = enrichedClients.filter((c) => c.statut === "EXPIRE").sort((a, b) => (a.dateExp || "").localeCompare(b.dateExp || ""));
    const avgGlobal = payments.length ? Math.round(payments.reduce((s, p) => s + (Number(p.montant) || 0), 0) / payments.length) : 0;
    const manqueAGagner = nbExpire * (panierMoyen || avgGlobal);

    // --- Taux de réabonnement ---
    const nbReabo = enrichedClients.filter((c) => c.renewedAt && (courante ? (String(c.renewedAt).slice(0, 10) > (depuis || "")) : String(c.renewedAt).startsWith(mois))).length;
    const nbExpireNonRenouv = enrichedClients.filter((c) => c.statut === "EXPIRE" && c.dateExp && inScope(c.dateExp)).length;
    const baseReabo = nbReabo + nbExpireNonRenouv;
    const tauxReabo = baseReabo > 0 ? Math.round((nbReabo / baseReabo) * 100) : null;

    // --- Jours offerts (bonus) de la portée (n'affecte pas la caisse) ---
    const bonusList = bonuses.filter((b) => inScope(b.date)).map((b) => ({ nom: b.clientNom || "-", jours: b.jours || 0, date: b.date, par: b.par }));
    const joursOfferts = bonusList.reduce((s, b) => s + (b.jours || 0), 0);

    return {
      courante,
      scopeLabel: courante ? (depuis ? `Période en cours · depuis le ${fmtDate(depuis)}` : "Période en cours · depuis le début") : moisLabel(mois),
      recettes, nbPaiements, panierMoyen, paiements, byMode,
      depenses: { fuelTotal, perdiemTotal, autresTotal, lignesTotal, total: depensesTotal, detail: depensesDetail,
        fuelCount: fuelList.length, perdiemCount: perdiemList.length, autresCount: autresList.length, lignesCount: lignesList.length },
      benefice, marge,
      clients: { total: enrichedClients.length, nbOk, nbAttention, nbExpire, nbAJour: nbOk + nbAttention, expiredList },
      manqueAGagner,
      reabo: { nbReabo, nbExpireNonRenouv, taux: tauxReabo },
      bonus: { jours: joursOfferts, count: bonusList.length, detail: bonusList },
      caisse: { totalEncaisse: caisseData.totalEncaisse, totalVerse: caisseData.totalVerse, resteAVerser: caisseData.resteAVerser },
    };
  }, [bilanScope, bilanMois, periodeActuelle, payments, fuelExpenses, perdiemExpenses, otherExpenses, expenseLines, enrichedClients, caisseData, bonuses]);

  const exportBilanCompletPDF = async () => {
    if (busyBilanPdf) return;
    setBusyBilanPdf(true);
    try {
      await generateBilanCompletPDF(bilanComplet);
      showToast("Bilan complet exporté (PDF).");
    } catch (e) {
      console.error(e);
      showToast("Erreur lors de l'export du bilan.");
    } finally {
      setBusyBilanPdf(false);
    }
  };
  const [busyBilanPdf, setBusyBilanPdf] = useState(false);
  const printBilan = async () => {
    if (busyBilanPdf) return;
    setBusyBilanPdf(true);
    try {
      const blob = await generateBilanPDF(bilanData, bilanMonthLabel, clients.length);
      // Nom lisible avec le mois en lettres : "Bilan-APESPOT-aout-2026.pdf"
      const moisLisible = bilanMonthLabel
        .normalize("NFD").replace(/[\u0300-\u036f]/g, "") // retire les accents
        .replace(/[\\/:*?"<>|]+/g, " ").trim().replace(/\s+/g, "-");
      const fileName = `Bilan-APESPOT-${moisLisible}.pdf`;
      await deliverPdf(blob, fileName, `Bilan comptable ${bilanMonthLabel}`);
    } catch (e) {
      console.error(e);
      showToast("Erreur lors de la génération du PDF.");
    } finally {
      setBusyBilanPdf(false);
    }
  };

  const loyaltyStats = useMemo(() => {
    const totalClients = clients.length;
    const expired = enrichedClients.filter((c) => c.statut === "EXPIRE").length;
    const activeRate = totalClients ? Math.round(((totalClients - expired) / totalClients) * 100) : 0;

    const paymentsByClient = {};
    payments.forEach((p) => {
      const key = (p.clientNom || "").trim().toLowerCase();
      if (!key) return;
      paymentsByClient[key] = (paymentsByClient[key] || 0) + 1;
    });
    const clientsWithPayment = Object.keys(paymentsByClient).length;
    const clientsRenewed = Object.values(paymentsByClient).filter((n) => n >= 2).length;
    const renewalRate = clientsWithPayment ? Math.round((clientsRenewed / clientsWithPayment) * 100) : 0;

    return { activeRate, renewalRate };
  }, [clients, enrichedClients, payments]);

  // ---------- Export CSV ----------
  const downloadCSV = (filename, rows) => {
    const csv = rows
      .map((r) => r.map((v) => {
        let s = String(v ?? "");
        // Neutralise l'injection de formule Excel : une valeur commençant par
        // = + - @ ou tabulation est préfixée d'une apostrophe (texte inerte).
        if (/^[=+\-@\t]/.test(s)) s = "'" + s;
        return /[",;\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
      }).join(";"))
      .join("\r\n");
    const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    showToast("Export CSV téléchargé.");
  };

  // Libellé du filtrage en cours (pour l'en-tête du PDF et info utilisateur).
  const exportFilterLabel = () => {
    const fmap = { ALL: null, EXPIRE: "Expirés", ATTENTION: "À surveiller", OK: "À jour" };
    const parts = [];
    if (fmap[filter]) parts.push(fmap[filter]);
    if (serverFilter !== "ALL") parts.push(serverFilter);
    if (search.trim()) parts.push(`« ${search.trim()} »`);
    return parts.length ? parts.join(" · ") : "Tous les clients";
  };

  // Export de la liste EN FONCTION DU FILTRAGE affiché (visibleClients).
  const exportClientsCSV = () => {
    setExportMenuOpen(false);
    const header = ["Client", "Offre", "Téléphone", "Serveur", "Date expiration", "Jours restants", "Statut", "Action"];
    const rows = [header, ...visibleClients.map((c) => [
      c.nom, c.offre || "", c.telephone || "", c.serveur || "", c.dateExp || "",
      c.jours === null ? "" : c.jours, c.statut, c.action || "",
    ])];
    downloadCSV(`clients_apespot_${new Date().toISOString().slice(0, 10)}.csv`, rows);
  };

  const exportClientsPDF = async () => {
    setExportMenuOpen(false);
    try {
      await generateClientsPDF(visibleClients, exportFilterLabel());
      showToast("Export PDF téléchargé.");
    } catch (e) {
      console.error(e);
      showToast("Erreur lors de l'export PDF.");
    }
  };

  const exportPaymentsCSV = () => {
    setExportPaymentsMenuOpen(false);
    const header = ["Client", "Montant", "Mode", "Date", "Nouvelle expiration", "Note"];
    const rows = [header, ...payments.map((p) => [p.clientNom || "", p.montant || 0, p.mode || "", p.date || "", p.newExpiration || "", p.note || ""])];
    downloadCSV(`paiements_apespot_${new Date().toISOString().slice(0, 10)}.csv`, rows);
  };

  const exportPaymentsPDF = async () => {
    setExportPaymentsMenuOpen(false);
    try {
      await generatePaymentsPDF(payments, "Tous les paiements");
      showToast("Export PDF téléchargé.");
    } catch (e) {
      console.error(e);
      showToast("Erreur lors de l'export PDF.");
    }
  };

  const exportComplaintsCSV = () => {
    const header = ["Client", "Raison", "Date de début", "Localisation", "Latitude", "Longitude", "Description", "Statut", "Créée le"];
    const rows = [header, ...complaints.map((c) => [
      c.clientNom || "", c.reason || "", c.dateDebut || "", c.localisation || "",
      c.latitude ?? "", c.longitude ?? "", c.description || "", c.status || "",
      c.createdAt ? new Date(c.createdAt).toLocaleString("fr-FR") : "",
    ])];
    downloadCSV(`reclamations_apespot_${new Date().toISOString().slice(0, 10)}.csv`, rows);
  };

  const exportTicketsCSV = () => {
    const header = ["Client", "Demande", "Statut", "Fichier", "Créée le"];
    const rows = [header, ...ticketRequests.map((r) => [
      r.clientNom || "", r.note || "", r.status || "", r.fileName || "",
      r.createdAt ? new Date(r.createdAt).toLocaleString("fr-FR") : "",
    ])];
    downloadCSV(`tickets_apespot_${new Date().toISOString().slice(0, 10)}.csv`, rows);
  };

  // ---------- Relance groupée (bulk WhatsApp) ----------
  const [bulkQueue, setBulkQueue] = useState([]);
  const [bulkIndex, setBulkIndex] = useState(0);
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkSkippedNoPhone, setBulkSkippedNoPhone] = useState(0);

  // Date du jour (AAAA-MM-JJ) pour repérer les clients déjà relancés aujourd'hui
  // (relance_le est partagé entre tous les admins via la base).
  const jourRelanceStr = (() => {
    const t = todayMidnight();
    const pad = (n) => String(n).padStart(2, "0");
    return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`;
  })();
  const dejaRelanceAujourdhui = (c) => c.relanceLe === jourRelanceStr;

  // Vrai si AUCUN modèle WhatsApp officiel ne couvre ce client (donc rien ne
  // partira). Seuls cas : date d'expiration manquante, ou J-3 (règle APESPOT :
  // aucun message le J-3). Tous les autres cas ont un modèle (dont "à jour").
  const relanceSansModele = (c) => {
    if (!c.dateExp) return true;
    const { jours } = computeStatus(c.dateExp);
    return jours === 3;
  };

  const openBulkNotify = () => {
    const atRisk = enrichedClients.filter((c) => c.statut === "EXPIRE" || c.statut === "ATTENTION");
    const withPhone = atRisk.filter((c) => normalizePhone(c.telephone));
    // On ne repropose PAS les clients déjà relancés aujourd'hui (par n'importe
    // quel admin), ni ceux sans modèle adapté (J-3), pour qui rien ne partirait.
    const sansModele = withPhone.filter((c) => relanceSansModele(c)).length;
    const aFaire = withPhone.filter((c) => !dejaRelanceAujourdhui(c) && !relanceSansModele(c));
    const dejaFaits = withPhone.filter((c) => dejaRelanceAujourdhui(c) && !relanceSansModele(c)).length;
    if (atRisk.length === 0) { showToast("Aucun client à risque actuellement. 🎉"); return; }
    if (aFaire.length === 0) {
      showToast(dejaFaits > 0
        ? `Tous les clients à risque ont déjà été relancés aujourd'hui. ✓ (${dejaFaits})`
        : sansModele > 0
          ? `Rien à envoyer : les clients restants sont à J-3 (pas de relance ce jour-là).`
          : "Aucun de ces clients n'a de numéro WhatsApp enregistré.");
      return;
    }
    setBulkQueue(aFaire);
    setBulkIndex(0);
    setBulkSkippedNoPhone(atRisk.length - withPhone.length);
    setBulkOpen(true);
  };
  const closeBulk = () => setBulkOpen(false);
  const bulkSendCurrent = () => {
    const c = bulkQueue[bulkIndex];
    if (c) sendWhatsApp(c);
    setBulkIndex((n) => n + 1);
  };
  const bulkSkipCurrent = () => setBulkIndex((n) => n + 1);

  // ---------- Messagerie & réclamations (partagées entre rôles) ----------
  const sendMessageHandler = async (clientId, clientNom, sender, body) => {
    if (!body.trim()) return;
    const payload = { clientId, clientNom, sender, body: body.trim() };
    try {
      const created = SUPABASE_CONFIGURED
        ? await insertMessageRow(payload)
        : { id: uid(), ...payload, createdAt: new Date().toISOString() };
      setMessages((ms) => [...ms, created]);
    } catch (e) {
      console.error(e);
      showToast("Erreur d'envoi du message.");
    }
  };

  // Notification silencieuse déclenchée par un événement (nouvelle réclamation, nouveau paiement...).
  // N'échoue jamais bruyamment : une erreur ici ne doit jamais bloquer l'action principale de l'utilisateur.
  const notifyStaff = (audience, title, body) => {
    fetch("/api/send-daily-reminder", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders() },
      body: JSON.stringify({ title, body, audience }),
    }).catch((e) => console.error("Erreur notification :", e));
  };

  const addComplaintHandler = async (complaintData) => {
    const payload = { ...complaintData, status: "nouveau", read: false };
    try {
      const created = SUPABASE_CONFIGURED
        ? await insertComplaintRow(payload)
        : { id: uid(), ...payload, createdAt: new Date().toISOString() };
      setComplaints((cs) => [created, ...cs]);
      notifyStaff("all", "Nouvelle réclamation", `${complaintData.clientNom} — ${complaintData.reason}`);
      return true;
    } catch (e) {
      console.error(e);
      showToast("Erreur d'envoi de la réclamation.");
      return false;
    }
  };

  // Pour une intervention signalée hors application (appel téléphonique, en personne...).
  // Réutilise entièrement le circuit existant (accord admin → position → carburant) : seule
  // la création de la réclamation change de point d'entrée.
  const saveNewComplaint = async () => {
    const { clientNom, reason, dateDebut, description } = newComplaintModal;
    if (!clientNom || !clientNom.trim()) { showToast("Le nom du client est requis."); return; }
    if (!reason || !reason.trim()) { showToast("Le motif est requis."); return; }
    const client = clients.find((c) => c.nom.trim().toLowerCase() === clientNom.trim().toLowerCase());
    const payload = {
      clientId: client?.id || null,
      clientNom: clientNom.trim(),
      reason: reason.trim(),
      dateDebut: dateDebut || null,
      localisation: "",
      latitude: client?.latitude ?? null,
      longitude: client?.longitude ?? null,
      description: description || "",
      // Créée par un admin = accord déjà donné implicitement. Créée par un technicien = doit
      // encore être approuvée, comme si le technicien venait de la demander.
      approvalStatus: authUser?.role === "admin" ? "approved" : "requested",
    };
    const ok = await addComplaintHandler(payload);
    if (ok) {
      setNewComplaintModal(null);
      if (!client?.latitude) {
        showToast("Réclamation créée — aucune position connue pour ce client, pense à l'ajouter depuis sa fiche.");
      } else {
        showToast("Réclamation créée.");
      }
    }
  };

  // ---------- Demandes de tickets (coupons revendeur) ----------
  const submitTicketRequestHandler = async (clientId, clientNom, note) => {
    const payload = { clientId, clientNom, note, status: "pending", filePath: null, fileName: null };
    try {
      const created = SUPABASE_CONFIGURED
        ? await insertTicketRequestRow(payload)
        : { id: uid(), ...payload, createdAt: new Date().toISOString() };
      setTicketRequests((rs) => [created, ...rs]);
      return true;
    } catch (e) {
      console.error(e);
      showToast("Erreur d'envoi de la demande de tickets.");
      return false;
    }
  };

  // Le client peut corriger ou annuler sa demande tant qu'elle n'a pas encore été traitée.
  const editTicketRequestHandler = async (id, note) => {
    try {
      if (SUPABASE_CONFIGURED) await updateTicketRequestRow(id, { note });
      setTicketRequests((rs) => rs.map((r) => (r.id === id ? { ...r, note } : r)));
      return true;
    } catch (e) {
      console.error(e);
      showToast("Erreur de modification de la demande.");
      return false;
    }
  };

  const deleteTicketRequestHandler = async (id) => {
    try {
      if (SUPABASE_CONFIGURED) await deleteTicketRequestRow(id);
      setTicketRequests((rs) => rs.filter((r) => r.id !== id));
    } catch (e) {
      console.error(e);
      showToast("Erreur de suppression de la demande.");
    }
  };

  // L'admin joint le PDF déjà prêt à la demande du client.
  const uploadTicketFileHandler = async (req, file) => {
    setBusyUploadId(req.id);
    try {
      const now = new Date().toISOString();
      if (SUPABASE_CONFIGURED) {
        const path = `${req.id}-${Date.now()}-${file.name}`;
        await sbStorageUpload(path, file);
        await updateTicketRequestRow(req.id, { status: "ready", file_path: path, file_name: file.name, ready_at: now });
        setTicketRequests((rs) => rs.map((r) => (r.id === req.id ? { ...r, status: "ready", filePath: path, fileName: file.name, readyAt: now } : r)));
      } else {
        // Mode démo : le PDF est gardé en base64 localement (pas de vrai stockage Supabase).
        const reader = new FileReader();
        const dataUrl = await new Promise((resolve, reject) => {
          reader.onload = () => resolve(reader.result);
          reader.onerror = reject;
          reader.readAsDataURL(file);
        });
        setTicketRequests((rs) => rs.map((r) => (r.id === req.id ? { ...r, status: "ready", filePath: dataUrl, fileName: file.name, readyAt: now } : r)));
      }
      showToast("Ticket envoyé au client.");
    } catch (e) {
      console.error(e);
      showToast("Erreur d'envoi du fichier.");
    } finally {
      setBusyUploadId(null);
    }
  };

  // « Déjà envoyé » : quand on a transmis le ticket au client hors de l'app
  // (ex. directement par WhatsApp), on marque la demande comme traitée pour
  // qu'elle ne reste pas « en attente ». Pas de fichier stocké dans l'app.
  const markTicketSentHandler = async (req) => {
    if (typeof window !== "undefined" && !window.confirm(`Marquer le ticket de "${req.clientNom}" comme déjà envoyé (ex. par WhatsApp) ? Il ne sera plus « en attente ».`)) return;
    const now = new Date().toISOString();
    try {
      if (SUPABASE_CONFIGURED) await updateTicketRequestRow(req.id, { status: "envoye_manuel", ready_at: now });
      setTicketRequests((rs) => rs.map((r) => (r.id === req.id ? { ...r, status: "envoye_manuel", readyAt: now } : r)));
      showToast("Ticket marqué comme déjà envoyé.");
    } catch (e) {
      console.error(e);
      showToast("Erreur lors du marquage.");
    }
  };

  // Le client télécharge le PDF ; le fichier est ensuite supprimé de Supabase Storage.
  // Ticket "Prêt" jamais téléchargé après 45 jours : le PDF est supprimé du stockage
  // pour ne pas encombrer Supabase indéfiniment.
  const TICKET_EXPIRY_MS = 45 * 24 * 60 * 60 * 1000;      // jamais téléchargé : 45 jours
  const TICKET_DELIVERED_KEEP_MS = 24 * 60 * 60 * 1000;    // téléchargé : gardé 24h puis supprimé
  const expireOldTicketsHandler = async (list) => {
    const now = Date.now();
    const isStaff = role !== "client";
    // À retirer : prêt depuis > 45j (jamais téléchargé) OU livré depuis > 24h.
    const toExpire = (list || []).filter((r) => {
      if (!r.readyAt) return false;
      const age = now - new Date(r.readyAt).getTime();
      if (r.status === "ready" && age > TICKET_EXPIRY_MS) return true;
      if (r.status === "delivered" && age > TICKET_DELIVERED_KEEP_MS) return true;
      return false;
    });
    // Le personnel supprime aussi le fichier physique des tickets déjà
    // expirés dont le PDF traîne encore (laissé par une session client, qui
    // n'a pas le droit de supprimer un fichier du stockage).
    const orphans = isStaff ? (list || []).filter((r) => r.status === "expired" && r.filePath) : [];
    if (toExpire.length === 0 && orphans.length === 0) return;

    for (const r of toExpire) {
      try {
        if (!SUPABASE_CONFIGURED) continue;
        if (isStaff && r.filePath) {
          await sbStorageDelete(r.filePath).catch(() => {});
          await updateTicketRequestRow(r.id, { status: "expired", file_path: null });
        } else {
          // Session client : on masque le ticket (statut expiré) mais on garde
          // le chemin pour que le personnel supprime le vrai fichier ensuite.
          await updateTicketRequestRow(r.id, { status: "expired" });
        }
      } catch (e) {
        console.error("Expiration ticket échouée:", e);
      }
    }
    for (const r of orphans) {
      try {
        await sbStorageDelete(r.filePath).catch(() => {});
        await updateTicketRequestRow(r.id, { file_path: null });
      } catch (e) {
        console.error("Nettoyage fichier ticket échoué:", e);
      }
    }
    const expiredIds = new Set(toExpire.map((r) => r.id));
    const orphanIds = new Set(orphans.map((r) => r.id));
    setTicketRequests((rs) => rs.map((r) => {
      if (expiredIds.has(r.id)) return { ...r, status: "expired", filePath: isStaff ? null : r.filePath };
      if (orphanIds.has(r.id)) return { ...r, filePath: null };
      return r;
    }));
  };

  // Historique de tickets : on garde les 10 demandes les plus récentes PAR
  // CLIENT (et non 10 au total, ce qui effaçait les tickets d'autres clients),
  // et on ne supprime JAMAIS une demande encore utile — seules les demandes
  // déjà « expirées » au-delà des 10 plus récentes de CE client sont retirées
  // définitivement (table + fichier PDF s'il en reste). Réservé au personnel :
  // une session client ne fait aucun ménage sur les données partagées.
  const TICKET_HISTORY_LIMIT = 10;
  const trimTicketRequestsHandler = async (list) => {
    if (role === "client") return;
    // Regroupe par client (identifiant si présent, sinon nom), puis applique le
    // plafond par groupe.
    const parClient = new Map();
    for (const r of list || []) {
      const cle = r.clientId || r.clientNom || "?";
      if (!parClient.has(cle)) parClient.set(cle, []);
      parClient.get(cle).push(r);
    }
    const toDelete = [];
    for (const groupe of parClient.values()) {
      const sorted = [...groupe].sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
      for (const r of sorted.slice(TICKET_HISTORY_LIMIT)) {
        // Au-delà des 10 plus récentes : on ne retire que les demandes terminées
        // (expirées), jamais une demande en attente / prête / livrée.
        if (r.status === "expired") toDelete.push(r);
      }
    }
    if (toDelete.length === 0) return;
    for (const r of toDelete) {
      try {
        if (SUPABASE_CONFIGURED) {
          if (r.filePath) await sbStorageDelete(r.filePath).catch(() => {});
          await deleteTicketRequestRow(r.id);
        }
      } catch (e) {
        console.error("Suppression ancienne demande de ticket échouée:", e);
      }
    }
    const deletedIds = new Set(toDelete.map((r) => r.id));
    setTicketRequests((rs) => rs.filter((r) => !deletedIds.has(r.id)));
  };

  const downloadAndDeleteTicketHandler = async (req) => {
    try {
      const url = SUPABASE_CONFIGURED ? await sbStorageSignedUrl(req.filePath) : req.filePath;
      const res = await fetch(url);
      // On vérifie que le fichier est bien arrivé AVANT de considérer la
      // livraison faite : sinon un lien expiré renvoyait un message d'erreur
      // (JSON) enregistré comme « ticket.pdf », et l'ancien code marquait
      // quand même la demande livrée / supprimait le vrai PDF.
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      if (blob.type && blob.type.includes("json")) throw new Error("fichier indisponible");
      await deliverPdf(blob, req.fileName || "ticket.pdf", "Ticket APESPOT WI-FI");

      // Première livraison : on marque « livré » et on démarre le compte à
      // rebours de 24h (réutilise ready_at), MAIS on GARDE le fichier — le
      // client peut le re-télécharger pendant 24h. La suppression du fichier
      // se fait automatiquement 24h après (voir expireOldTicketsHandler).
      if (req.status !== "delivered") {
        const now = new Date().toISOString();
        if (SUPABASE_CONFIGURED) {
          await updateTicketRequestRow(req.id, { status: "delivered", ready_at: now });
        }
        setTicketRequests((rs) => rs.map((r) => (r.id === req.id ? { ...r, status: "delivered", readyAt: now } : r)));
        showToast("Ticket téléchargé ✓ — disponible encore 24h.");
      } else {
        showToast("Ticket téléchargé ✓");
      }
    } catch (e) {
      console.error(e);
      showToast("Téléchargement impossible — réessaie dans un instant.");
    }
  };

  // ---------- Gestion des durées de tickets (éditables par l'admin) ----------
  const addTicketDuration = async (label) => {
    const clean = label.trim();
    if (!clean) return;
    const payload = { label: clean, sortOrder: ticketDurations.length };
    try {
      const created = SUPABASE_CONFIGURED ? await insertTicketDurationRow(payload) : { id: uid(), ...payload };
      setTicketDurations((ds) => [...ds, created]);
    } catch (e) {
      console.error(e);
      showToast("Erreur d'ajout de la durée.");
    }
  };

  const editTicketDuration = async (id, label) => {
    const clean = label.trim();
    if (!clean) return;
    const existing = ticketDurations.find((d) => d.id === id);
    try {
      if (SUPABASE_CONFIGURED) await updateTicketDurationRow(id, { label: clean, sortOrder: existing?.sortOrder ?? 0 });
      setTicketDurations((ds) => ds.map((d) => (d.id === id ? { ...d, label: clean } : d)));
    } catch (e) {
      console.error(e);
      showToast("Erreur de modification de la durée.");
    }
  };

  const deleteTicketDuration = async (id) => {
    if (!window.confirm("Supprimer cette durée ?")) return;
    try {
      if (SUPABASE_CONFIGURED) await deleteTicketDurationRow(id);
      setTicketDurations((ds) => ds.filter((d) => d.id !== id));
    } catch (e) {
      console.error(e);
      showToast("Erreur de suppression de la durée.");
    }
  };

  // ---------- Carburant (frais de déplacement technicien) ----------
  const captureOfficeLocation = async () => {
    showToast("Recherche de la position en cours…");
    let pos;
    try {
      pos = await obtenirPositionFiable();
    } catch (err) {
      showToast(messageErreurGeoloc(err));
      return;
    }
    const loc = { lat: pos.coords.latitude, lng: pos.coords.longitude };
    try {
      if (SUPABASE_CONFIGURED) {
        await Promise.all([
          saveSetting("office_lat", String(loc.lat)),
          saveSetting("office_lng", String(loc.lng)),
        ]);
      }
      setOfficeLocation(loc);
      showToast("Position du local enregistrée.");
    } catch (e) {
      console.error(e);
      showToast("Erreur d'enregistrement de la position.");
    }
  };

  const updateFuelRate = async (value) => {
    const rate = Number(value);
    if (!rate || rate <= 0) {
      showToast("Indique un tarif valide.");
      return;
    }
    try {
      if (SUPABASE_CONFIGURED) await saveSetting("fuel_rate_per_km", String(rate));
      setFuelRatePerKm(rate);
      showToast(`Tarif carburant mis à jour : ${rate} FCFA/km.`);
    } catch (e) {
      console.error(e);
      showToast("Erreur d'enregistrement du tarif.");
    }
  };

  const logFuelExpense = async (complaint, technicienNom, technicienId) => {
    const busyKey = complaint._tourDistanceKm != null ? "tour" : complaint.id;
    if (busyFuelId === busyKey) return;
    setBusyFuelId(busyKey);
    if (!officeLocation) { setBusyFuelId(null); return; }
    let distanceKm;
    if (complaint._tourDistanceKm != null) {
      distanceKm = complaint._tourDistanceKm; // tournée à plusieurs arrêts, déjà calculée (retour au point A inclus)
    } else {
      if (complaint.latitude == null || complaint.longitude == null) { setBusyFuelId(null); return; }
      // Toujours depuis le local, quelle que soit la position réelle capturée par le technicien.
      const origin = officeLocation;
      distanceKm = haversineKm(origin.lat, origin.lng, complaint.latitude, complaint.longitude) * 2; // aller-retour
    }
    const montant = Math.round(distanceKm * fuelRatePerKm);
    if (totalDepensesEngagees + montant > caisseData.totalEncaisse) {
      showToast(`Impossible : les dépenses dépasseraient le total encaissé (${fmtFCFA(caisseData.totalEncaisse)}).`);
      return;
    }
    try {
      const payload = { complaintId: complaint.id, technicienId: technicienId || null, technicienNom, clientNom: complaint.clientNom, distanceKm, montant, approvalStatus: isPrincipalAdmin ? "approved" : "pending" };
      const created = SUPABASE_CONFIGURED
        ? await insertFuelExpenseRow(payload)
        : { id: uid(), ...payload, status: "a_payer", createdAt: new Date().toISOString() };
      setFuelExpenses((fs) => [created, ...fs]);
      showToast(`Déplacement enregistré : ${distanceKm.toFixed(1)} km · ${fmtFCFA(montant)}`);

      // Enregistrer le déplacement = le technicien démarre l'intervention.
      if (complaint.id && complaint.status !== "resolu" && complaint.status !== "en_cours") {
        if (SUPABASE_CONFIGURED) await updateComplaintRow(complaint.id, { status: "en_cours" });
        setComplaints((cs) => cs.map((c) => (c.id === complaint.id ? { ...c, status: "en_cours" } : c)));
      }
    } catch (e) {
      console.error(e);
      showToast("Erreur d'enregistrement du déplacement.");
    } finally {
      setBusyFuelId(null);
    }
  };

  const markFuelExpensePaid = async (expense) => {
    try {
      if (SUPABASE_CONFIGURED) await markFuelExpensePaidRow(expense.id);
      setFuelExpenses((fs) => fs.map((f) => (f.id === expense.id ? { ...f, status: "paye", paidAt: new Date().toISOString() } : f)));
    } catch (e) {
      console.error(e);
      showToast("Erreur de mise à jour.");
    }
  };

  const markAllFuelExpensesPaid = async (technicienNom) => {
    const unpaid = fuelExpenses.filter((f) => f.technicienNom === technicienNom && f.status === "a_payer" && f.approvalStatus === "approved");
    if (unpaid.length === 0) return;
    const total = unpaid.reduce((s, f) => s + (Number(f.montant) || 0), 0);
    if (!window.confirm(`Confirmer le paiement de ${fmtFCFA(total)} à "${technicienNom}" (${unpaid.length} déplacement(s)) ? Le compteur repassera à 0.`)) return;
    try {
      if (SUPABASE_CONFIGURED) {
        await Promise.all(unpaid.map((f) => markFuelExpensePaidRow(f.id)));
      }
      const paidIds = new Set(unpaid.map((f) => f.id));
      setFuelExpenses((fs) => fs.map((f) => (paidIds.has(f.id) ? { ...f, status: "paye", paidAt: new Date().toISOString() } : f)));
      showToast(`${fmtFCFA(total)} payé à ${technicienNom}.`);
    } catch (e) {
      console.error(e);
      showToast("Erreur de mise à jour.");
    }
  };

  // ---------- Lignes de dépenses récurrentes ----------
  const saveExpenseLine = async (line) => {
    if (busySaveExpenseLine) return;
    if (line.editingId && !isPrincipalAdmin) {
      showToast("Seul l'administrateur principal peut modifier une ligne.");
      return;
    }
    if (!line.nom.trim() || !Number(line.montant)) {
      showToast("Nom et montant requis.");
      return;
    }
    setBusySaveExpenseLine(true);
    const payload = { nom: line.nom.trim(), montant: Number(line.montant), dateExp: line.dateExp || null, note: line.note || "" };
    try {
      if (line.editingId) {
        if (SUPABASE_CONFIGURED) await updateExpenseLineRow(line.editingId, payload);
        setExpenseLines((ls) => ls.map((l) => (l.id === line.editingId ? { ...l, ...payload } : l)));
      } else {
        const created = SUPABASE_CONFIGURED ? await insertExpenseLineRow(payload) : { id: uid(), ...payload, createdAt: new Date().toISOString() };
        setExpenseLines((ls) => [...ls, created]);
      }
      setExpenseLineModal(null);
      showToast("Ligne enregistrée.");
    } catch (e) {
      console.error(e);
      showToast("Erreur d'enregistrement de la ligne.");
    } finally {
      setBusySaveExpenseLine(false);
    }
  };

  const deleteExpenseLine = async (line) => {
    if (!isPrincipalAdmin) {
      showToast("Seul l'administrateur principal peut supprimer une ligne.");
      return;
    }
    if (!window.confirm(`Supprimer la ligne "${line.nom}" ?`)) return;
    try {
      if (SUPABASE_CONFIGURED) await deleteExpenseLineRow(line.id);
      setExpenseLines((ls) => ls.filter((l) => l.id !== line.id));
      logActivity("delete_line", `Ligne de dépense "${line.nom}" supprimée`);
      showToast("Ligne supprimée.");
    } catch (e) {
      console.error(e);
      showToast("Erreur de suppression.");
    }
  };

  const markExpenseLinePaid = async (line) => {
    const currentMonth = new Date().toISOString().slice(0, 7);
    const previousDateExp = line.dateExp || null;
    const newDateExp = line.dateExp ? computeRenewedExpirationLigne(line.dateExp) : null;
    const paidActionAt = new Date().toISOString();
    const newTotalPaid = (Number(line.totalPaid) || 0) + (Number(line.montant) || 0);
    try {
      if (SUPABASE_CONFIGURED) await markLinePaidRow(line.id, currentMonth, newDateExp, previousDateExp, newTotalPaid);
      setExpenseLines((ls) => ls.map((l) => (l.id === line.id ? { ...l, lastPaidMonth: currentMonth, dateExp: newDateExp || l.dateExp, previousDateExp, paidActionAt, totalPaid: newTotalPaid } : l)));
      showToast(newDateExp ? `"${line.nom}" payée — prochaine échéance le ${fmtDate(newDateExp)}.` : `"${line.nom}" marquée payée pour ce mois.`);
    } catch (e) {
      console.error(e);
      showToast("Erreur de mise à jour.");
    }
  };

  const undoLinePayment = async (line) => {
    if (!isPrincipalAdmin) {
      showToast("Seul l'administrateur principal peut annuler un paiement.");
      return;
    }
    if (line.paidActionAt && Date.now() - new Date(line.paidActionAt).getTime() > UNDO_PAYMENT_WINDOW_MS) {
      showToast("Délai d'annulation dépassé (72h). Modifie la date manuellement si besoin.");
      return;
    }
    if (!window.confirm(`Annuler le paiement de "${line.nom}" ? L'échéance reviendra au ${fmtDate(line.previousDateExp)}.`)) return;
    const newTotalPaid = Math.max(0, (Number(line.totalPaid) || 0) - (Number(line.montant) || 0));
    try {
      if (SUPABASE_CONFIGURED) await undoLinePaymentRow(line.id, line.previousDateExp, newTotalPaid);
      setExpenseLines((ls) => ls.map((l) => (l.id === line.id ? { ...l, lastPaidMonth: null, dateExp: line.previousDateExp, previousDateExp: null, paidActionAt: null, totalPaid: newTotalPaid } : l)));
      logActivity("undo_line_payment", `Paiement de la ligne "${line.nom}" annulé`);
      showToast(`Paiement annulé pour "${line.nom}".`);
    } catch (e) {
      console.error(e);
      showToast("Erreur d'annulation.");
    }
  };

  // ---------- Perdiem ----------
  const addPerdiem = async (personneNom, montant, note) => {
    if (busyPerdiem) return;
    if (!personneNom.trim() || !Number(montant)) {
      showToast("Nom et montant requis.");
      return;
    }
    if (totalDepensesEngagees + Number(montant) > caisseData.totalEncaisse) {
      showToast(`Impossible : les dépenses dépasseraient le total encaissé (${fmtFCFA(caisseData.totalEncaisse)}).`);
      return;
    }
    setBusyPerdiem(true);
    // Si le nom correspond à un compte enregistré (Admin/Technicien), le perdiem est rattaché
    // automatiquement à ce compte pour qu'il apparaisse dans son onglet "Mon argent".
    const matchedUser = users.find((u) => u.nom.trim().toLowerCase() === personneNom.trim().toLowerCase());
    const payload = { personneId: matchedUser?.id || null, personneNom: personneNom.trim(), montant: Number(montant), note: note || "", approvalStatus: isPrincipalAdmin ? "approved" : "pending" };
    try {
      const created = SUPABASE_CONFIGURED
        ? await insertPerdiemRow(payload)
        : { id: uid(), ...payload, status: "a_payer", createdAt: new Date().toISOString() };
      setPerdiemExpenses((ps) => [created, ...ps]);
      showToast("Perdiem enregistré.");
    } catch (e) {
      console.error(e);
      showToast("Erreur d'enregistrement.");
    } finally {
      setBusyPerdiem(false);
    }
  };

  const markPerdiemPaid = async (p) => {
    try {
      if (SUPABASE_CONFIGURED) await markPerdiemPaidRow(p.id);
      setPerdiemExpenses((ps) => ps.map((x) => (x.id === p.id ? { ...x, status: "paye", paidAt: new Date().toISOString() } : x)));
    } catch (e) {
      console.error(e);
      showToast("Erreur de mise à jour.");
    }
  };

  const savePerdiemEdit = async () => {
    const { editingId, personneNom, montant, note } = perdiemModal;
    const original = perdiemExpenses.find((p) => p.id === editingId);
    if (original && !canModifyEntry(original.createdAt)) {
      showToast("Passé 24h, seul l'administrateur principal peut modifier un perdiem.");
      return;
    }
    if (!personneNom.trim() || !Number(montant)) {
      showToast("Nom et montant requis.");
      return;
    }
    const matchedUser = users.find((u) => u.nom.trim().toLowerCase() === personneNom.trim().toLowerCase());
    const payload = { personneId: matchedUser?.id || null, personneNom: personneNom.trim(), montant: Number(montant), note: note || "" };
    try {
      if (SUPABASE_CONFIGURED) await updatePerdiemRow(editingId, payload);
      setPerdiemExpenses((ps) => ps.map((p) => (p.id === editingId ? { ...p, ...payload } : p)));
      setPerdiemModal(null);
      showToast("Perdiem modifié.");
    } catch (e) {
      console.error(e);
      showToast("Erreur de mise à jour.");
    }
  };

  const markAllPerdiemPaid = async (personneNom) => {
    const unpaid = perdiemExpenses.filter((p) => p.personneNom === personneNom && p.status === "a_payer" && p.approvalStatus === "approved");
    if (unpaid.length === 0) return;
    const total = unpaid.reduce((s, p) => s + (Number(p.montant) || 0), 0);
    if (!window.confirm(`Confirmer le paiement de ${fmtFCFA(total)} à "${personneNom}" ?`)) return;
    try {
      if (SUPABASE_CONFIGURED) await Promise.all(unpaid.map((p) => markPerdiemPaidRow(p.id)));
      const paidIds = new Set(unpaid.map((p) => p.id));
      setPerdiemExpenses((ps) => ps.map((p) => (paidIds.has(p.id) ? { ...p, status: "paye", paidAt: new Date().toISOString() } : p)));
      showToast(`${fmtFCFA(total)} payé à ${personneNom}.`);
    } catch (e) {
      console.error(e);
      showToast("Erreur de mise à jour.");
    }
  };

  // ---------- Autres dépenses ----------
  const addOtherExpense = async (description, montant) => {
    if (busyOtherExpense) return;
    if (!description.trim() || !Number(montant)) {
      showToast("Description et montant requis.");
      return;
    }
    if (totalDepensesEngagees + Number(montant) > caisseData.totalEncaisse) {
      showToast(`Impossible : les dépenses dépasseraient le total encaissé (${fmtFCFA(caisseData.totalEncaisse)}).`);
      return;
    }
    setBusyOtherExpense(true);
    const payload = { description: description.trim(), montant: Number(montant), approvalStatus: isPrincipalAdmin ? "approved" : "pending", createdById: authUser?.id || null, createdByNom: authUser?.nom || null };
    try {
      const created = SUPABASE_CONFIGURED
        ? await insertOtherExpenseRow(payload)
        : { id: uid(), ...payload, createdAt: new Date().toISOString() };
      setOtherExpenses((os) => [created, ...os]);
      showToast("Dépense ajoutée.");
    } catch (e) {
      console.error(e);
      showToast("Erreur d'ajout.");
    } finally {
      setBusyOtherExpense(false);
    }
  };

  // Prévient par WhatsApp la personne qui a initié une dépense, une fois celle-ci
  // validée ou rejetée par l'admin principal. Best-effort : si on n'a ni
  // identifiant ni numéro, on le signale discrètement sans bloquer.
  //   - fuel    : le technicien (technicienId / technicienNom)
  //   - perdiem : la personne   (personneId / personneNom)
  //   - other   : le créateur   (createdById / createdByNom)
  const notifierInitiateurDepense = async (type, item, decision, motif) => {
    const initId =
      type === "fuel" ? item.technicienId : type === "perdiem" ? item.personneId : item.createdById;
    const initNom =
      type === "fuel" ? item.technicienNom : type === "perdiem" ? item.personneNom : item.createdByNom;
    if (!initId && !initNom) return; // aucune personne rattachée (ancienne dépense) → rien à faire
    // Retrouve la fiche de l'initiateur : par identifiant, sinon par nom exact.
    const fiche =
      (initId && users.find((u) => u.id === initId)) ||
      (initNom && users.find((u) => (u.nom || "").trim().toLowerCase() === initNom.trim().toLowerCase())) ||
      null;
    // Inutile de se notifier soi-même (l'admin principal valide sa propre dépense).
    if (fiche && authUser && fiche.id === authUser.id) return;
    const tel = normalizePhone(fiche?.telephone || "");
    if (!tel) {
      showToast(`${initNom || "L'initiateur"} n'a pas de numéro enregistré — non notifié.`);
      return;
    }
    // Libellé du type, identique à celui du modèle officiel côté serveur.
    const typeLabel = type === "fuel" ? "Carburant" : type === "perdiem" ? "Perdiem" : "Autre dépense";
    if (!SUPABASE_CONFIGURED) return;
    // Envoi via le modèle WhatsApp officiel (depense_validee / depense_rejetee),
    // côté serveur : seul canal fiable hors de la fenêtre de 24 h. Best-effort.
    try {
      const res = await fetch("/api/send-daily-reminder", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        body: JSON.stringify({
          action: "notif_depense",
          telephone: tel,
          montant: item.montant,
          type: typeLabel,
          decision,
          motif: decision === "rejected" ? (motif || "") : "",
        }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        console.error("Notif dépense (initiateur) :", d.error || res.status);
      }
    } catch (e) {
      console.error("Notif dépense (initiateur) :", e);
    }
  };

  // ---------- Validation des dépenses par l'admin principal ----------
  // decision: "approved" (valider) | "rejected" (rejeter, non déduite = revient à la caisse)
  const decideExpense = async (type, item, decision, motif) => {
    if (!isPrincipalAdmin) { showToast("Seul l'admin principal peut valider une dépense."); return; }
    if (decision === "rejected" && !(motif || "").trim()) { showToast("Le motif de rejet est obligatoire."); return; }
    const table = type === "fuel" ? "wifi_fuel_expenses" : type === "perdiem" ? "wifi_perdiem" : "wifi_other_expenses";
    const by = authUser?.nom || null;
    const motifFinal = decision === "rejected" ? (motif || "").trim() : null;
    const patch = { approvalStatus: decision, decidedBy: by, decidedAt: new Date().toISOString(), rejetMotif: motifFinal };
    try {
      if (SUPABASE_CONFIGURED) await setExpenseApprovalRow(table, item.id, decision, by, motifFinal);
      const apply = (arr) => arr.map((x) => (x.id === item.id ? { ...x, ...patch } : x));
      if (type === "fuel") setFuelExpenses(apply);
      else if (type === "perdiem") setPerdiemExpenses(apply);
      else setOtherExpenses(apply);
      logActivity(decision === "approved" ? "approve_expense" : "reject_expense", `Dépense ${type} ${decision === "approved" ? "validée" : `rejetée (motif : ${motifFinal})`} — ${fmtFCFA(item.montant)}`);
      showToast(decision === "approved" ? "Dépense validée." : "Dépense rejetée (non déduite de la caisse).");
      // Prévient l'initiateur de la dépense par WhatsApp (best-effort : ne bloque
      // jamais la validation elle-même).
      notifierInitiateurDepense(type, item, decision, motifFinal).catch(() => {});
    } catch (e) {
      console.error(e);
      showToast("Erreur de validation.");
    }
  };

  const saveOtherExpenseEdit = async () => {
    const { editingId, description, montant } = otherExpenseModal;
    const original = otherExpenses.find((o) => o.id === editingId);
    if (original && !canModifyEntry(original.createdAt)) {
      showToast("Passé 24h, seul l'administrateur principal peut modifier cette dépense.");
      return;
    }
    if (!description.trim() || !Number(montant)) {
      showToast("Description et montant requis.");
      return;
    }
    const payload = { description: description.trim(), montant: Number(montant) };
    try {
      if (SUPABASE_CONFIGURED) await updateOtherExpenseRow(editingId, payload);
      setOtherExpenses((os) => os.map((o) => (o.id === editingId ? { ...o, ...payload } : o)));
      setOtherExpenseModal(null);
      showToast("Dépense modifiée.");
    } catch (e) {
      console.error(e);
      showToast("Erreur de mise à jour.");
    }
  };

  const deleteOtherExpense = async (o) => {
    if (!window.confirm(`Supprimer "${o.description}" ?`)) return;
    try {
      if (SUPABASE_CONFIGURED) await deleteOtherExpenseRow(o.id);
      setOtherExpenses((os) => os.filter((x) => x.id !== o.id));
      logActivity("delete_other_expense", `Autre dépense supprimée — "${o.description}" (${fmtFCFA(o.montant)})`);
      showToast("Dépense supprimée.");
    } catch (e) {
      console.error(e);
      showToast("Erreur de suppression.");
    }
  };

  const deleteFuelExpense = async (f) => {
    if (!isPrincipalAdmin) { showToast("Seul l'admin principal peut supprimer une dépense."); return; }
    if (!window.confirm(`Supprimer ce déplacement de ${fmtFCFA(f.montant)} (${f.technicienNom || "—"}${f.clientNom ? ` → ${f.clientNom}` : ""}) ?`)) return;
    try {
      if (SUPABASE_CONFIGURED) await deleteFuelExpenseRow(f.id);
      setFuelExpenses((fs) => fs.filter((x) => x.id !== f.id));
      logActivity("delete_fuel", `Déplacement supprimé — ${fmtFCFA(f.montant)}`);
      showToast("Déplacement supprimé.");
    } catch (e) {
      console.error(e);
      showToast("Erreur de suppression.");
    }
  };

  const deletePerdiemExpense = async (p) => {
    if (!isPrincipalAdmin) { showToast("Seul l'admin principal peut supprimer une dépense."); return; }
    if (!window.confirm(`Supprimer ce perdiem de ${fmtFCFA(p.montant)} (${p.personneNom}) ?`)) return;
    try {
      if (SUPABASE_CONFIGURED) await deletePerdiemRow(p.id);
      setPerdiemExpenses((ps) => ps.filter((x) => x.id !== p.id));
      logActivity("delete_perdiem", `Perdiem supprimé — ${fmtFCFA(p.montant)}`);
      showToast("Perdiem supprimé.");
    } catch (e) {
      console.error(e);
      showToast("Erreur de suppression.");
    }
  };



  const updateComplaintStatusHandler = async (id, status) => {
    const patch = { status };
    if (status === "resolu") patch.resolved_at = new Date().toISOString();
    try {
      if (SUPABASE_CONFIGURED) await updateComplaintRow(id, patch);
      setComplaints((cs) => cs.map((c) => (c.id === id ? { ...c, status, resolvedAt: patch.resolved_at || c.resolvedAt } : c)));
    } catch (e) {
      console.error(e);
      showToast("Erreur de mise à jour du statut.");
    }
  };

  // ---------- Accord admin avant intervention (condition du paiement du déplacement) ----------
  const replyToComplaint = async (complaint) => {
    const text = (complaintReplyDrafts[complaint.id] || "").trim();
    if (!text || busyComplaintReplyId === complaint.id) return;
    setBusyComplaintReplyId(complaint.id);
    try {
      const client = clients.find((c) => c.nom === complaint.clientNom);
      const payload = { clientId: client?.id || complaint.clientId, clientNom: complaint.clientNom, sender: "company", body: text };
      const created = SUPABASE_CONFIGURED
        ? await insertMessageRow(payload)
        : { id: uid(), ...payload, createdAt: new Date().toISOString() };
      setMessages((ms) => [...ms, created]);
      setComplaintReplyDrafts((d) => ({ ...d, [complaint.id]: "" }));
      showToast("Réponse envoyée au client.");
    } catch (e) {
      console.error(e);
      showToast("Erreur d'envoi de la réponse.");
    } finally {
      setBusyComplaintReplyId(null);
    }
  };

  const requestInterventionApproval = async (complaint) => {
    try {
      if (SUPABASE_CONFIGURED) await updateComplaintRow(complaint.id, { approval_status: "requested" });
      setComplaints((cs) => cs.map((c) => (c.id === complaint.id ? { ...c, approvalStatus: "requested" } : c)));
      showToast("Demande d'accord envoyée à l'administrateur.");
    } catch (e) {
      console.error(e);
      showToast("Erreur d'envoi de la demande.");
    }
  };

  const setInterventionApproval = async (complaint, approvalStatus) => {
    try {
      const patch = { approval_status: approvalStatus };
      // Dès que l'admin autorise, la réclamation passe automatiquement "En cours".
      if (approvalStatus === "approved" && complaint.status === "nouveau") {
        patch.status = "en_cours";
      }
      if (SUPABASE_CONFIGURED) await updateComplaintRow(complaint.id, patch);
      setComplaints((cs) => cs.map((c) => (c.id === complaint.id ? { ...c, approvalStatus, status: patch.status || c.status } : c)));
      showToast(approvalStatus === "approved" ? "Intervention approuvée — passée en cours." : "Intervention refusée.");
    } catch (e) {
      console.error(e);
      showToast("Erreur de mise à jour.");
    }
  };

  // Le technicien capture sa position réelle juste avant de partir (remplace le local comme point A
  // pour le calcul du carburant de cette intervention précise).
  const captureTechnicienStartPosition = async (complaint) => {
    showToast("Recherche de la position en cours…");
    let pos;
    try {
      pos = await obtenirPositionFiable();
    } catch (err) {
      showToast(messageErreurGeoloc(err));
      return;
    }
    const lat = pos.coords.latitude, lng = pos.coords.longitude;
    try {
      if (SUPABASE_CONFIGURED) await updateComplaintRow(complaint.id, { technicien_start_lat: lat, technicien_start_lng: lng });
      setComplaints((cs) => cs.map((c) => (c.id === complaint.id ? { ...c, technicienStartLat: lat, technicienStartLng: lng } : c)));
      showToast("Position de départ enregistrée.");
    } catch (e) {
      console.error(e);
      showToast("Erreur d'enregistrement de la position.");
    }
  };

  const [posConfirm, setPosConfirm] = useState(null); // { run, hint, question, thanks } | null
  const [posThanks, setPosThanks] = useState(null);   // message de rappel | null
  const requestSetClientLocation = (complaint) => setPosConfirm({ run: () => captureClientLocationByTechnicien(complaint), ...POS_CONTEXTE_CLIENT });
  const requestCaptureClientLocationDirect = (client) => setPosConfirm({ run: () => captureClientLocationDirect(client), ...POS_CONTEXTE_CLIENT });
  const requestCaptureOfficeLocation = () => setPosConfirm({ run: () => captureOfficeLocation(), ...POS_CONTEXTE_BASE });

  const captureClientLocationByTechnicien = async (complaint) => {
    showToast("Recherche de la position en cours…");
    let pos;
    try {
      pos = await obtenirPositionFiable();
    } catch (err) {
      showToast(messageErreurGeoloc(err));
      return;
    }
    const lat = pos.coords.latitude, lng = pos.coords.longitude;
    try {
      if (SUPABASE_CONFIGURED) {
        await updateComplaintRow(complaint.id, { latitude: lat, longitude: lng });
      }
      setComplaints((cs) => cs.map((c) => (c.id === complaint.id ? { ...c, latitude: lat, longitude: lng } : c)));
      // Mémorise aussi cette position sur la fiche client, pour ses prochaines réclamations.
      const client = clients.find((cl) => cl.nom === complaint.clientNom);
      if (client) await saveClientLocationHandler(client.id, lat, lng);
      showToast("Position du client enregistrée et mémorisée.");
    } catch (e) {
      console.error(e);
      showToast("Erreur d'enregistrement de la position.");
    }
  };

  // Capture directe, depuis la fiche client — utile quand le client n'a jamais fait de
  // réclamation via l'app et qu'aucune position n'est donc mémorisée pour lui.
  const captureClientLocationDirect = async (client) => {
    showToast("Recherche de la position en cours…");
    let pos;
    try {
      pos = await obtenirPositionFiable();
    } catch (err) {
      showToast(messageErreurGeoloc(err));
      return;
    }
    const lat = pos.coords.latitude, lng = pos.coords.longitude;
    try {
      await saveClientLocationHandler(client.id, lat, lng);
      showToast(`Position de "${client.nom}" enregistrée.`);
    } catch (e) {
      console.error(e);
      showToast(`Échec de l'enregistrement : ${e.message || e}`);
    }
  };

  const saveTechnicienComment = async (complaint, text) => {
    try {
      if (SUPABASE_CONFIGURED) await updateComplaintRow(complaint.id, { technicien_comment: text });
      setComplaints((cs) => cs.map((c) => (c.id === complaint.id ? { ...c, technicienComment: text } : c)));
      showToast("Commentaire enregistré.");
      return true;
    } catch (e) {
      console.error(e);
      showToast("Erreur d'enregistrement du commentaire.");
      return false;
    }
  };


  const markClientMessagesReadHandler = async (clientId, clientNom) => {
    try {
      if (SUPABASE_CONFIGURED) await markClientMessagesReadRow(clientId, clientNom);
      setMessages((ms) => ms.map((m) => (m.clientNom === clientNom && m.sender === "company" ? { ...m, read: true } : m)));
    } catch (e) {
      console.error(e);
    }
  };

  const saveClientLocationHandler = async (clientId, latitude, longitude) => {
    if (!clientId) throw new Error("Client introuvable (identifiant manquant).");
    if (SUPABASE_CONFIGURED) {
      const rows = await sbFetch(`wifi_clients?id=eq.${clientId}`, { method: "PATCH", body: JSON.stringify({ latitude, longitude }) });
      // PostgREST renvoie les lignes modifiées. Un tableau vide = aucune ligne
      // touchée (client introuvable côté base) : c'est un échec, pas un succès.
      if (Array.isArray(rows) && rows.length === 0) {
        throw new Error("Aucune ligne mise à jour côté base.");
      }
    }
    setClients((cs) => cs.map((c) => (c.id === clientId ? { ...c, latitude, longitude } : c)));
  };

  // ---------- Demandes de paiement initiées par le client ----------
  const submitPaymentRequestHandler = async (clientId, clientNom, montant, mode, note) => {
    const payload = { clientId, clientNom, montant, mode, note, status: "pending" };
    try {
      const created = SUPABASE_CONFIGURED
        ? await insertPaymentRequestRow(payload)
        : { id: uid(), ...payload, createdAt: new Date().toISOString() };
      setPaymentRequests((rs) => [created, ...rs]);
      notifyStaff("admin", "Nouvelle demande de paiement", `${clientNom} — ${fmtFCFA(Number(montant))} (${mode})`);
      return true;
    } catch (e) {
      console.error(e);
      showToast("Erreur d'envoi de la demande de paiement.");
      return false;
    }
  };

  // L'admin ouvre le formulaire de paiement pré-rempli à partir de la demande du client.
  // _fromRenewal : après validation, même parcours que le réabonnement fait par
  // l'admin — fenêtre de confirmation puis envoi WhatsApp au client via OK.
  const acceptPaymentRequest = (req) => {
    const c = findClientByName(req.clientNom);
    // Garde-fou anti double-réabonnement, comme sur le bouton « Réabonné ».
    if (c) {
      if (!canRenewClient(c)) {
        showToast(`Attends encore ${renewCooldownMinutesLeft(c)} min avant de réabonner à nouveau, ou contacte l'administrateur principal.`);
        return;
      }
      const garde = renewGuardMessage(c);
      if (garde && !window.confirm(garde)) return;
    }
    setPendingRequestId(req.id);
    setPaymentModal({
      editingId: null,
      clientNom: req.clientNom,
      montant: req.montant,
      mode: req.mode,
      date: new Date().toISOString().slice(0, 10),
      newExpiration: c ? computeRenewedExpirationFromRequest(c.dateExp, req.createdAt) : "",
      note: req.note || "",
      _fromRenewal: true,
    });
  };

  const rejectPaymentRequest = (req) => {
    setRejectPaymentModal({ request: req, reason: "" });
  };

  const confirmRejectPaymentRequest = async () => {
    if (!rejectPaymentModal) return;
    const { request: req, reason } = rejectPaymentModal;
    if (!reason.trim()) return;
    try {
      if (SUPABASE_CONFIGURED) await updatePaymentRequestRow(req.id, { status: "rejected", reject_reason: reason });
      setPaymentRequests((rs) => rs.map((r) => (r.id === req.id ? { ...r, status: "rejected", rejectReason: reason } : r)));

      // Notifie le client dans son fil de messages.
      const client = clients.find((c) => c.nom === req.clientNom);
      const notifyBody = `Ta demande de paiement de ${fmtFCFA(req.montant)} (${req.mode}) a été refusée. Motif : ${reason}`;
      const payload = { clientId: client?.id || req.clientId, clientNom: req.clientNom, sender: "company", body: notifyBody };
      const createdMsg = SUPABASE_CONFIGURED
        ? await insertMessageRow(payload)
        : { id: uid(), ...payload, createdAt: new Date().toISOString() };
      setMessages((ms) => [...ms, createdMsg]);

      setRejectPaymentModal(null);
      logActivity("reject_payment", `Demande de paiement de "${req.clientNom}" (${fmtFCFA(req.montant)}) refusée — motif : ${reason}`);
      showToast("Demande refusée, client notifié.");
    } catch (e) {
      console.error(e);
      showToast("Erreur de mise à jour de la demande.");
    }
  };

  // ---------- Gestion des utilisateurs (Admin / Technicien) ----------
  const openAddUser = () => setUserModal({ editingId: null, nom: "", role: "technicien", pin: generateUserPin(), telephone: "" });
  const openEditUser = (u) => setUserModal({ editingId: u.id, nom: u.nom, role: u.role, pin: u.pin, telephone: u.telephone || "" });
  const closeUserModal = () => setUserModal(null);

  const saveUserModal = async () => {
    if (busySaveUser) return;
    const { editingId, nom, role, pin, telephone } = userModal;
    if (!nom.trim()) return showToast("Le nom est requis.");
    if (!pin.trim()) return showToast("Le code PIN est requis.");
    const pinPropre = pin.trim();
    // Anti-forçage : un code NOUVEAU ou MODIFIÉ doit faire au moins 6 chiffres.
    // Un code existant plus court reste accepté tel quel — on peut modifier le
    // nom d'un compte sans être obligé de rallonger son code du même coup.
    const existant = editingId ? users.find((u) => u.id === editingId) : null;
    if (pinPropre !== (existant && existant.pin) && !/^\d{6,}$/.test(pinPropre)) {
      return showToast("Le code PIN doit comporter au moins 6 chiffres.");
    }
    const payload = { nom: nom.trim(), role, pin: pinPropre, telephone: (telephone || "").trim() };
    // Un PIN doit être unique par rôle : deux comptes du même rôle avec le
    // même PIN, et l'un se connecterait sous l'identité de l'autre.
    if (users.some((x) => x.id !== editingId && x.role === role && x.pin === payload.pin)) {
      return showToast("Ce code PIN est déjà utilisé par un autre compte de ce rôle — choisis-en un autre.");
    }
    setBusySaveUser(true);
    try {
      if (editingId) {
        const before = users.find((u) => u.id === editingId);
        if (SUPABASE_CONFIGURED) await updateUserRow(editingId, payload);
        setUsers((us) => us.map((u) => (u.id === editingId ? { ...u, ...payload } : u)));
        logActivity("update_user", `Compte "${payload.nom}" (${payload.role}) modifié${before && before.pin !== payload.pin ? " · PIN changé" : ""}`);
        showToast("Utilisateur mis à jour.");
      } else {
        const created = SUPABASE_CONFIGURED ? await insertUserRow(payload) : { id: uid(), ...payload, createdAt: new Date().toISOString() };
        setUsers((us) => [...us, created]);
        logActivity("create_user", `Compte "${payload.nom}" (${payload.role}) créé`);
        showToast("Utilisateur créé.");
      }
      closeUserModal();
    } catch (e) {
      console.error(e);
      showToast("Erreur d'enregistrement Supabase.");
    } finally {
      setBusySaveUser(false);
    }
  };

  const deleteUser = async (u) => {
    if (u.role === "admin" && users.filter((x) => x.role === "admin").length <= 1) {
      showToast("Impossible de supprimer le dernier compte Admin.");
      return;
    }
    if (u.isPrincipal) {
      showToast("Transfère d'abord le rôle d'administrateur principal, puis supprime ce compte.");
      return;
    }
    if (u.role === "admin" && !isPrincipalAdmin) {
      showToast("Seul l'administrateur principal peut supprimer un compte Admin.");
      return;
    }
    const isSelf = u.id === authUser?.id;
    if (window.confirm(`Supprimer l'utilisateur "${u.nom}" ?${isSelf ? " Tu seras déconnecté immédiatement." : ""}`)) {
      try {
        if (SUPABASE_CONFIGURED) await deleteUserRow(u.id);
        setUsers((us) => us.filter((x) => x.id !== u.id));
        logActivity("delete_user", `Compte "${u.nom}" (${u.role}) supprimé`);
        showToast("Utilisateur supprimé.");
        if (isSelf) handleLogout();
      } catch (e) {
        console.error(e);
        showToast("Erreur de suppression Supabase.");
      }
    }
  };

  // ---------- Réinitialisation complète de l'application (zone de danger) ----------
  const openResetAppModal = () => {
    if (!isPrincipalAdmin) return;
    const code = String(Math.floor(1000 + Math.random() * 9000));
    setResetAppModal({ code, input: "" });
  };

  const confirmResetApplication = async () => {
    if (!resetAppModal || !isPrincipalAdmin) return;
    try {
      if (SUPABASE_CONFIGURED) {
        await Promise.all([
          sbFetch("wifi_payments?id=not.is.null", { method: "DELETE" }),
          sbFetch("wifi_versements?id=not.is.null", { method: "DELETE" }).catch(() => {}),
          sbFetch("wifi_messages?id=not.is.null", { method: "DELETE" }),
          sbFetch("wifi_complaints?id=not.is.null", { method: "DELETE" }),
          sbFetch("wifi_payment_requests?id=not.is.null", { method: "DELETE" }),
          sbFetch("wifi_ticket_requests?id=not.is.null", { method: "DELETE" }),
        ]);
        // Best-effort : vide aussi les fichiers restants dans les buckets (tickets, reçus).
        await Promise.all([sbStorageClearBucket(TICKETS_BUCKET), sbStorageClearBucket(RECEIPTS_BUCKET)]).catch(() => {});
      } else {
        [LOCAL_PAYMENTS_KEY, LOCAL_VERSEMENTS_KEY, LOCAL_MESSAGES_KEY, LOCAL_COMPLAINTS_KEY, LOCAL_PAYMENT_REQUESTS_KEY, LOCAL_TICKET_REQUESTS_KEY].forEach((k) =>
          localStorage.removeItem(k)
        );
      }

      setPayments([]);
      setVersements([]);
      setMessages([]);
      setComplaints([]);
      setPaymentRequests([]);
      setTicketRequests([]);

      setResetAppModal(null);
      logActivity("reset_application", "Réinitialisation complète de l'application (paiements, versements, messages, réclamations, demandes)");
      showToast("Application réinitialisée. Clients et comptes Admin/Technicien conservés.");
    } catch (e) {
      console.error(e);
      showToast("Erreur lors de la réinitialisation.");
    }
  };

  const stayConnected = () => {
    lastActivityRef.current = Date.now();
    setSessionWarningSeconds(0);
  };

  const handleLogout = () => {
    localStorage.removeItem(SESSION_KEY);
    setSessionToken(null);
    setRole(null);
    setAuthClient(null);
    setAuthUser(null);
  };

  const today = todayMidnight();

  if (loading || !sessionChecked) {
    return (
      <div className="wifi-app">
        <style>{CSS}</style>
        <div className="empty">Chargement des données Supabase…</div>
      </div>
    );
  }

  if (!role) {
    return (
      <LoginScreen
        clients={clients}
        users={users}
        complaints={complaints}
        onAdminLogin={(u) => { lastActivityRef.current = Date.now(); setAuthUser(u); setRole("admin"); }}
        onTechLogin={(u) => { lastActivityRef.current = Date.now(); setAuthUser(u); setRole("technicien"); }}
        onClientLogin={(c) => { lastActivityRef.current = Date.now(); setAuthClient(c); setRole("client"); }}
      />
    );
  }

  if (role === "technicien") {
    return (
      <TechnicienView
        clients={clients}
        enrichedClients={enrichedClients}
        messages={messages}
        complaints={complaints}
        ticketRequests={ticketRequests}
        officeLocation={officeLocation}
        fuelExpenses={fuelExpenses}
        fuelRatePerKm={fuelRatePerKm}
        busyFuelId={busyFuelId}
        clientModal={clientModal}
        setClientModal={setClientModal}
        openAddClient={openAddClient}
        closeClientModal={closeClientModal}
        saveClientModal={saveClientModal}
        busySaveClient={busySaveClient}
        newComplaintModal={newComplaintModal}
        setNewComplaintModal={setNewComplaintModal}
        saveNewComplaint={saveNewComplaint}
        perdiemExpenses={perdiemExpenses}
        onSendMessage={sendMessageHandler}
        onUpdateComplaintStatus={updateComplaintStatusHandler}
        onUploadTicketFile={uploadTicketFileHandler}
        onMarkTicketSent={markTicketSentHandler}
        onLogFuelExpense={logFuelExpense}
        onRequestApproval={requestInterventionApproval}
        onCaptureStartPosition={captureTechnicienStartPosition}
        onSetClientLocation={requestSetClientLocation}
        onCaptureClientLocation={requestCaptureClientLocationDirect}
        onMarkStaffRead={markStaffMessagesReadHandler}
        onShowToast={showToast}
        onSaveTechnicienComment={saveTechnicienComment}
        busyUploadId={busyUploadId}
        onLogout={handleLogout}
        authUser={authUser}
        sessionWarningSeconds={sessionWarningSeconds}
        onStayConnected={stayConnected}
        toast={toast}
        posConfirm={posConfirm}
        setPosConfirm={setPosConfirm}
        posThanks={posThanks}
        setPosThanks={setPosThanks}
      />
    );
  }

  if (role === "client") {
    return (
      <ClientView
        client={authClient}
        clients={clients}
        payments={payments}
        paymentRequests={paymentRequests}
        complaints={complaints}
        messages={messages}
        ticketRequests={ticketRequests}
        ticketDurations={ticketDurations}
        onSendMessage={sendMessageHandler}
        onAddComplaint={addComplaintHandler}
        onSubmitPaymentRequest={submitPaymentRequestHandler}
        onSubmitTicketRequest={submitTicketRequestHandler}
        onEditTicketRequest={editTicketRequestHandler}
        onDeleteTicketRequest={deleteTicketRequestHandler}
        onDownloadTicket={downloadAndDeleteTicketHandler}
        onAddTicketDuration={addTicketDuration}
        onEditTicketDuration={editTicketDuration}
        onDeleteTicketDuration={deleteTicketDuration}
        onMarkMessagesRead={markClientMessagesReadHandler}
        onSaveClientLocation={saveClientLocationHandler}
        onLogout={handleLogout}
        sessionWarningSeconds={sessionWarningSeconds}
        onStayConnected={stayConnected}
        toast={toast}
      />
    );
  }

  return (
    <div className="wifi-app">
      <style>{CSS}</style>
      {loadError && <div className="chart-card" style={{ borderColor: "var(--red)", color: "var(--red)" }}>{loadError}</div>}
      {!SUPABASE_CONFIGURED && !loadError && (
        <div className="chart-card" style={{ borderColor: "var(--amber)", color: "var(--amber)", fontSize: 12.5 }}>
          Mode démo local — les données sont sauvegardées dans ce navigateur uniquement. Une fois déployée sur Vercel, l'application utilise la vraie base via les fonctions serveur sécurisées.
        </div>
      )}

      <div className="topbar">
      <header>
        <div className="brand">
          <div className="brand-mark brand-mark-logo">
            <img src={LOGO_DATA_URI} alt="Apé Spot WiFi" />
          </div>
          <div>
            <h1>APESPOT WI-FI</h1>
            <div className="sub">Gestion des clients</div>
          </div>
          <button className="logout-link reminder-btn-mobile" onClick={async () => { const r = await subscribeToDailyReminder(authUser); showToast(r.message); }}>🔔</button>
        </div>
        <div className="today-box">
          <span className="label">Aujourd'hui</span>
          <span className="val">
            {today.toLocaleDateString("fr-FR", { weekday: "short", day: "2-digit", month: "short", year: "numeric" })}
          </span>
          <button className="logout-link logout-inline reminder-btn-desktop" onClick={async () => { const r = await subscribeToDailyReminder(authUser); showToast(r.message); }}>🔔 Rappels</button>
          <span className="logout-link logout-inline" style={{ cursor: "default", fontWeight: 700, color: isPrincipalAdmin ? "var(--cyan)" : "var(--amber)" }} title={isPrincipalAdmin ? "Administrateur principal" : "Administrateur (non principal)"}>
            👤 {authUser?.nom || "—"}{isPrincipalAdmin ? " · principal" : ""}
          </span>
          <button className="logout-link logout-inline" onClick={handleLogout}>Déconnexion</button>
        </div>
      </header>

      {sessionWarningSeconds > 0 && (
        <div className="session-warning">
          ⏳ Déconnexion dans {sessionWarningSeconds}s pour inactivité
          <button className="btn-add" onClick={stayConnected}>Rester connecté</button>
        </div>
      )}

      {(() => {
        const tabDefs = [
          { key: "dashboard", label: "Tableau de bord", badge: 0 },
          { key: "alerts", label: "Alertes WiFi", badge: 0 },
          { key: "payments", label: "Paiements", badge: pendingRequests.length },
          { key: "complaints", label: "Réclamations", badge: newComplaintsCount },
          { key: "messages", label: "Messages", badge: unansweredThreadsCount, onSelect: () => setActiveThreadClient(null) },
          { key: "tickets", label: "Tickets", badge: pendingTicketRequests.length },
          { key: "fuel", label: "Dépenses", badge: unpaidFuelCount + unpaidPerdiemCount + (isPrincipalAdmin ? pendingApprovalsCount : 0) },
          { key: "caisse", label: "Caisse", badge: 0 },
          { key: "users", label: "Utilisateurs", badge: 0 },
          { key: "money", label: "Mon argent", badge: 0 },
          ...(isPrincipalAdmin ? [{ key: "bilan", label: "Bilan", badge: 0 }] : []),
          ...(isPrincipalAdmin ? [{ key: "notify", label: "Notifications", badge: 0 }] : []),
          ...(isPrincipalAdmin ? [{ key: "historique", label: "Historique", badge: 0 }] : []),
          ...(isPrincipalAdmin ? [{ key: "diffusion", label: "Diffusion", badge: 0 }] : []),
        ];
        const goTab = (t) => { setTab(t.key); if (t.onSelect) t.onSelect(); setDrawerOpen(false); setOpenGroup(null); };
        const current = tabDefs.find((t) => t.key === tab);
        const totalBadge = tabDefs.reduce((s, t) => s + (t.badge || 0), 0);
        // Regroupement DESKTOP uniquement : on garde les principaux en haut
        // (Tableau de bord, Alertes WiFi, Paiements) et on réunit le reste sous
        // des onglets « groupe ». Une 2e barre de sous-onglets apparaît quand un
        // groupe est actif. Le menu mobile (tiroir ☰) reste à plat, inchangé.
        const byKey = Object.fromEntries(tabDefs.map((t) => [t.key, t]));
        const standaloneKeys = ["dashboard", "alerts", "payments"];
        const groups = [
          { key: "g_support", label: "Support", members: ["complaints", "messages", "tickets"] },
          { key: "g_finances", label: "Finances", members: ["fuel", "caisse", "bilan"] },
          { key: "g_gestion", label: "Gestion", members: ["users", "money", "notify", "historique", "diffusion"] },
        ];
        const groupMembers = (g) => g.members.map((k) => byKey[k]).filter(Boolean);
        const groupBadge = (g) => groupMembers(g).reduce((s, t) => s + (t.badge || 0), 0);
        const activeGroup = groups.find((g) => g.members.includes(tab));
        return (
          <>
            <div className="tabs tabs-desktop" ref={tabsRef}>
              {standaloneKeys.map((k) => byKey[k] && (
                <button key={k} className={`tab ${tab === k ? "active" : ""}`} onClick={() => goTab(byKey[k])}>
                  {byKey[k].label}{byKey[k].badge > 0 && <span className="tab-badge">{byKey[k].badge}</span>}
                </button>
              ))}
              {groups.map((g) => {
                const active = activeGroup && activeGroup.key === g.key;
                const b = groupBadge(g);
                const open = openGroup === g.key;
                return (
                  <div key={g.key} className="tab-group-wrap">
                    <button className={`tab tab-group ${active ? "active" : ""}`} onClick={() => setOpenGroup(open ? null : g.key)}>
                      {g.label} ▾{b > 0 && <span className="tab-badge">{b}</span>}
                    </button>
                    {open && (
                      <>
                        <div className="group-backdrop" onClick={() => setOpenGroup(null)} />
                        <div className="group-pop">
                          {groupMembers(g).map((t) => (
                            <button key={t.key} className={`group-it ${tab === t.key ? "act" : ""}`} onClick={() => goTab(t)}>
                              <span className="nm">{t.label}</span>{t.badge > 0 && <span className="tab-badge">{t.badge}</span>}
                            </button>
                          ))}
                        </div>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
            <div className="tabs-mobile-wrap">
              <button className="tabs-mobile-btn" onClick={() => setDrawerOpen((v) => !v)}>
                <span className="burger">☰</span>
                <span className="nm">{current ? current.label : "Menu"}</span>
                {totalBadge > 0 && <span className="tab-badge">{totalBadge}</span>}
                <span className={`mb-chev ${drawerOpen ? "open" : ""}`}>▾</span>
              </button>
              {drawerOpen && (
                <>
                  <div className="drawer-backdrop" onClick={() => setDrawerOpen(false)} />
                  <div className="drawer-pop">
                    {tabDefs.map((t) => (
                      <button key={t.key} className={`drawer-it ${tab === t.key ? "act" : ""}`} onClick={() => goTab(t)}>
                        <span className="nm">{t.label}</span>{t.badge > 0 && <span className="tab-badge">{t.badge}</span>}
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>
          </>
        );
      })()}
      </div>

      {tab === "dashboard" && (
        <div className="view active">
          <div className="stats">
            <div className="stat expire"><div className="n">{clientsToCutToday.length}</div><div className="l">Clients à couper aujourd'hui</div></div>
            <div className="stat attention"><div className="n">{pendingRequests.length}</div><div className="l">Paiements en attente</div></div>
            <div className="stat ok"><div className="n">{unresolvedComplaintsCount}</div><div className="l">Réclamations non résolues</div></div>
            <div className="stat total"><div className="n">{stats.total}</div><div className="l">Total clients</div></div>
          </div>

          {clientsToCutToday.length > 0 && (
            <div className="chart-card" style={{ borderColor: "var(--red)" }}>
              <div className="ctitle" style={{ color: "var(--red)" }}>À COUPER AUJOURD'HUI ({clientsToCutToday.length})</div>
              {clientsToCutToday.map((c) => (
                <div key={c.id} className="rah-item" style={{ cursor: "pointer" }} onClick={() => { setTab("alerts"); setRowActionsClient(c); }}>
                  <span>{c.nom}</span>
                  <span className="exp-date">{c.offre || "—"}</span>
                  <Badge statut={c.statut} />
                </div>
              ))}
            </div>
          )}

          {pendingRequests.length > 0 && (
            <div className="chart-card" style={{ borderColor: "var(--amber)" }}>
              <div className="ctitle" style={{ color: "var(--amber)" }}>DEMANDES DE PAIEMENT EN ATTENTE ({pendingRequests.length})</div>
              {pendingRequests.map((r) => (
                <div key={r.id} className="rah-item">
                  <span>{r.clientNom}</span>
                  <span>{r.mode}</span>
                  <span className="rah-amount" style={{ color: "var(--amber)" }}>{fmtFCFA(r.montant)}</span>
                </div>
              ))}
              <button className="btn-cancel" style={{ width: "100%", marginTop: 10 }} onClick={() => setTab("payments")}>Voir dans Paiements →</button>
            </div>
          )}

          {unresolvedComplaintsCount > 0 && (
            <div className="chart-card">
              <div className="ctitle">RÉCLAMATIONS NON RÉSOLUES ({unresolvedComplaintsCount})</div>
              {complaints.filter((c) => c.status !== "resolu").slice(0, 5).map((c) => (
                <div key={c.id} className="rah-item">
                  <span>{c.clientNom}</span>
                  <span>{c.reason}</span>
                  <span className="badge ATTENTION">{c.status === "nouveau" ? "Nouveau" : "En cours"}</span>
                </div>
              ))}
              <button className="btn-cancel" style={{ width: "100%", marginTop: 10 }} onClick={() => setTab("complaints")}>Voir dans Réclamations →</button>
            </div>
          )}

          {pendingExpensesTotal > 0 && (
            <div className="chart-card" style={{ borderColor: "var(--red)" }}>
              <div className="ctitle" style={{ color: "var(--red)" }}>DÉPENSES EN ATTENTE DE PAIEMENT</div>
              <div style={{ fontSize: 13, color: "var(--text-dim)", marginBottom: 10 }}>
                Carburant + Perdiem + Lignes non payées ce mois : <strong style={{ color: "var(--red)" }}>{fmtFCFA(pendingExpensesTotal)}</strong>
              </div>
              <button className="btn-cancel" style={{ width: "100%" }} onClick={() => setTab("fuel")}>Voir dans Dépenses →</button>
            </div>
          )}

          {pendingTicketRequests.length > 0 && (
            <div className="chart-card" style={{ borderColor: "var(--cyan)" }}>
              <div className="ctitle" style={{ color: "var(--cyan)" }}>TICKETS EN ATTENTE ({pendingTicketRequests.length})</div>
              {pendingTicketRequests.slice(0, 5).map((r) => (
                <div key={r.id} className="rah-item">
                  <span>{r.clientNom}</span>
                  <span>{r.note || "—"}</span>
                  <span className="badge ATTENTION">En attente</span>
                </div>
              ))}
              <button className="btn-cancel" style={{ width: "100%", marginTop: 10 }} onClick={() => setTab("tickets")}>Voir dans Tickets →</button>
            </div>
          )}

          {clientsToCutToday.length === 0 && pendingRequests.length === 0 && unresolvedComplaintsCount === 0 && pendingExpensesTotal === 0 && pendingTicketRequests.length === 0 && (
            <div className="empty">Rien à traiter pour l'instant — tout est à jour 🎉</div>
          )}
        </div>
      )}

      {tab === "alerts" && (
        <div className="view active">
          <div className="stats">
            <div className="stat expire"><div className="n">{stats.expire}</div><div className="l">Expirés</div></div>
            <div className="stat attention"><div className="n">{stats.attention}</div><div className="l">À surveiller</div></div>
            <div className="stat ok"><div className="n">{stats.ok}</div><div className="l">À jour</div></div>
            <div className="stat total"><div className="n">{stats.total}</div><div className="l">Total clients</div></div>
          </div>

          <div className="toolbar">
            <div className="search">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="11" cy="11" r="7" /><path d="M21 21l-4.3-4.3" /></svg>
              <input placeholder="Rechercher un client..." value={search} onChange={(e) => setSearch(e.target.value)} />
            </div>
            <div className="chips">
              {["ALL", "EXPIRE", "ATTENTION", "OK"].map((f) => (
                <button key={f} className={`chip ${filter === f ? "active" : ""}`} onClick={() => setFilter(f)}>
                  {f === "ALL" ? "Tous" : f === "EXPIRE" ? "Expiré" : f === "ATTENTION" ? "Attention" : "OK"}
                </button>
              ))}
            </div>
            <button className="btn-add" onClick={openAddClient}>
              <svg viewBox="0 0 24 24" fill="none" stroke="#08201C" strokeWidth="2.4" strokeLinecap="round"><path d="M12 5v14M5 12h14" /></svg>
              Nouveau client
            </button>
            <button className="btn-add btn-report" onClick={openBulkNotify}>
              <svg viewBox="0 0 24 24" fill="none" stroke="var(--cyan)" strokeWidth="2.4" strokeLinecap="round"><path d="M3 11l18-8-8 18-2-8-8-2Z" /></svg>
              Relance groupée
            </button>
            <div className="export-menu-wrap">
              <button className="btn-add btn-report" onClick={() => setExportMenuOpen((v) => !v)}>
                <svg viewBox="0 0 24 24" fill="none" stroke="var(--cyan)" strokeWidth="2.4" strokeLinecap="round"><path d="M12 3v12M7 10l5 5 5-5" /><path d="M4 19h16" /></svg>
                Export ▾
              </button>
              {exportMenuOpen && (
                <>
                  <div className="export-backdrop" onClick={() => setExportMenuOpen(false)} />
                  <div className="export-menu">
                    <button onClick={exportClientsCSV}>📊 Excel</button>
                    <button onClick={exportClientsPDF}>📄 PDF</button>
                  </div>
                </>
              )}
            </div>
          </div>

          {availableServers.length > 0 && (
            <div className="chips" style={{ marginTop: -8, marginBottom: 18 }}>
              <button className={`chip ${serverFilter === "ALL" ? "active" : ""}`} onClick={() => setServerFilter("ALL")}>
                Tous
              </button>
              {availableServers.map((s) => (
                <button key={s} className={`chip ${serverFilter === s ? "active" : ""}`} onClick={() => setServerFilter(s)}>
                  {s}
                </button>
              ))}
            </div>
          )}

          <div className="table-shell client-list-shell has-server-col">
            <div className="client-list-scroll">
              <div className="client-list-header">
                <span onClick={() => toggleSort("nom")}>Client</span>
                <span className="col-offre">Offre</span>
                <span onClick={() => toggleSort("jours")}>Jours · Statut</span>
                <span className="col-server">Serveur</span>
              </div>
              <div>
                {visibleClients.slice(0, clientPageSize).map((c) => {
                  const jc = jourClass(c.jours, c.statut);
                  const actionCls = c.statut === "EXPIRE" ? "urgent" : c.statut === "ATTENTION" ? "warn" : "";
                  return (
                    <div key={c.id} className="client-row row-clickable" onClick={() => setRowActionsClient(c)}>
                      <div className="client-row-top">
                        <div className="client-row-left">
                          <SignalBars statut={c.statut} />
                          <span className="client-row-name" style={{ color: "#FFFFFF", fontWeight: 700, fontFamily: "'Baskerville Old Face', Georgia, serif" }}>{c.nom}</span>
                        </div>
                        <span className="client-row-offre">{c.offre || "—"}</span>
                        <Badge statut={c.statut} />
                        <span className="client-row-server">{c.serveur || ""}</span>
                      </div>
                      <div className="client-row-meta">
                        <span className={`jours ${jc}`}>{c.jours === null ? "—" : (c.jours > 0 ? "+" : "") + c.jours + " j"}</span>
                        <span className="dot">·</span>
                        <span className="exp-date">{fmtDate(c.dateExp)}</span>
                        <span className="dot">·</span>
                        <span className={`action-text ${actionCls}`}>{c.action}</span>
                        {c.statut === "ATTENTION" && (
                          <>
                            <span className="dot">·</span>
                            {c.jours === 3
                              ? <span style={{ color: "#8a94a6", fontWeight: 700 }}>pas de relance</span>
                              : dejaRelanceAujourdhui(c)
                                ? <span style={{ color: "#25D366", fontWeight: 700 }}>✓ relancé</span>
                                : <span style={{ color: "#e8a33d", fontWeight: 700 }}>⏳ à relancer</span>}
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
              {visibleClients.length === 0 && <div className="empty">Aucun client ne correspond à ce filtre.</div>}
              {visibleClients.length > clientPageSize && (
                <button
                  className="btn-cancel"
                  style={{ width: "100%", marginTop: 12 }}
                  onClick={() => setClientPageSize((n) => n + 40)}
                >
                  Charger plus ({visibleClients.length - clientPageSize} restants)
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {tab === "payments" && (
        <div className="view active">
          {isPrincipalAdmin && (
            <div className="chart-card" style={{ marginBottom: 20 }}>
              <div className="ctitle">TABLEAU DE BORD PAIEMENTS (ADMIN PRINCIPAL)</div>

              <div style={{ fontSize: 12, color: "var(--text-dim)", fontWeight: 700, marginBottom: 8 }}>PAR MODE DE PAIEMENT</div>
              {paymentsDashboard.modes.length === 0 && <div className="empty">Aucun paiement enregistré pour l'instant.</div>}
              {paymentsDashboard.modes.map(([mode, d]) => (
                <div key={mode} className="rah-item">
                  <span>{mode}</span>
                  <span style={{ color: "var(--text-faint)", fontSize: 11.5 }}>{d.count} paiement(s)</span>
                  <span className="rah-amount" style={{ color: "var(--cyan)" }}>{fmtFCFA(d.total)}</span>
                </div>
              ))}

              <div style={{ fontSize: 12, color: "var(--text-dim)", fontWeight: 700, margin: "16px 0 8px" }}>HISTORIQUE PAR MOIS</div>
              {paymentsDashboard.months.length === 0 ? (
                <div className="empty">Aucun paiement enregistré pour l'instant.</div>
              ) : (
                <>
                  <div className="field" style={{ marginBottom: 12 }}>
                    <select value={dashboardMonth || paymentsDashboard.months[0][0]} onChange={(e) => setDashboardMonth(e.target.value)}>
                      {paymentsDashboard.months.map(([month, d]) => (
                        <option key={month} value={month}>
                          {new Date(month + "-01").toLocaleDateString("fr-FR", { month: "long", year: "numeric" })} — {d.count} paiement(s), {fmtFCFA(d.total)}
                        </option>
                      ))}
                    </select>
                  </div>
                  {(() => {
                    const selectedMonth = dashboardMonth || paymentsDashboard.months[0][0];
                    // Paiements NON versés en haut, puis une bande jaune, puis les versés en dessous.
                    // Le bouton ✓ marque un paiement comme versé (il descend sous la bande).
                    const monthPayments = payments.filter((p) => (p.date || "").slice(0, 7) === selectedMonth);
                    const nonVerses = monthPayments.filter((p) => !p.verse).sort((a, b) => (b.date || "").localeCompare(a.date || ""));
                    const verses = monthPayments.filter((p) => p.verse).sort((a, b) => (b.date || "").localeCompare(a.date || ""));
                    const renderPay = (p) => (
                      <div key={p.id} className="rah-item">
                        <span>{p.clientNom}</span>
                        <span style={{ color: "var(--text-faint)", fontSize: 11.5 }}>{fmtDate(p.date)} · {p.mode}</span>
                        <span className="rah-amount" style={{ color: p.verse ? "var(--text-faint)" : "var(--green)" }}>{fmtFCFA(p.montant)}</span>
                        {isPrincipalAdmin && (
                          <button className="icon-btn" title={p.verse ? "Marquer NON versé" : "Marquer versé"} onClick={() => togglePaymentVerse(p)}>{p.verse ? "↩" : "✓"}</button>
                        )}
                      </div>
                    );
                    return (
                      <div className="scroll-list">
                        {monthPayments.length === 0 && <div className="empty">Aucun paiement ce mois-ci.</div>}
                        {nonVerses.map(renderPay)}
                        {monthPayments.length > 0 && (
                          <div className="verse-band">⬇ Déjà remis à l'administrateur (en dessous)</div>
                        )}
                        {verses.map(renderPay)}
                      </div>
                    );
                  })()}
                </>
              )}
            </div>
          )}
          {pendingRequests.length > 0 && (
            <div className="chart-card" style={{ borderColor: "var(--amber)" }}>
              <div className="ctitle" style={{ color: "var(--amber)" }}>DEMANDES DE PAIEMENT EN ATTENTE ({pendingRequests.length})</div>
              {pendingRequests.map((r) => (
                <div key={r.id} className="request-row">
                  <div>
                    <div className="request-client">{r.clientNom}</div>
                    <div className="request-meta">{fmtFCFA(r.montant)} · {r.mode}{(r.mode === "Flooz" || r.mode === "Mix by Yas") && r.note ? ` · Réf: ${r.note}` : ""}</div>
                    <div className="request-date">{r.createdAt ? new Date(r.createdAt).toLocaleString("fr-FR") : ""}</div>
                  </div>
                  <div className="request-actions">
                    <button className="row-action-btn del" style={{ padding: "8px 12px" }} onClick={() => rejectPaymentRequest(r)}>Refuser</button>
                    <button className="row-action-btn wa" style={{ padding: "8px 12px", color: "var(--green)" }} onClick={() => acceptPaymentRequest(r)}>Accepter</button>
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="stats">
            <div className="stat total"><div className="n">{fmtFCFA(paymentStats.total)}</div><div className="l">Total encaissé</div></div>
            <div className="stat ok"><div className="n">{fmtFCFA(paymentStats.totalMonth)}</div><div className="l">Ce mois-ci</div></div>
            <div className="stat attention"><div className="n">{paymentStats.count}</div><div className="l">Paiements enregistrés</div></div>
            <div className="stat expire"><div className="n">{fmtFCFA(paymentStats.avg)}</div><div className="l">Montant moyen</div></div>
          </div>

          <div className="chart-card">
            <div className="ctitle">ENCAISSEMENTS DES 6 DERNIERS MOIS</div>
            <div className="chart-bars">
              {chartData.map((m) => (
                <div className="chart-col" key={m.key}>
                  <div className="cval">{m.sum ? Math.round(m.sum / 1000) + "k" : ""}</div>
                  <div className="bar" style={{ height: m.pct }} />
                  <div className="clabel">{m.label}</div>
                </div>
              ))}
            </div>
          </div>

          <div className="chart-card">
            <div className="ctitle">FIDÉLITÉ CLIENTS</div>
            <div className="loyalty-row">
              <div className="loyalty-item">
                <div className="loyalty-val">{loyaltyStats.activeRate}%</div>
                <div className="loyalty-label">Clients actifs (non expirés)</div>
              </div>
              <div className="loyalty-item">
                <div className="loyalty-val loyalty-green">{loyaltyStats.renewalRate}%</div>
                <div className="loyalty-label">Taux de renouvellement</div>
              </div>
            </div>
          </div>

          <div className="toolbar">
            <div className="search">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="11" cy="11" r="7" /><path d="M21 21l-4.3-4.3" /></svg>
              <input placeholder="Rechercher un paiement..." value={paySearch} onChange={(e) => setPaySearch(e.target.value)} />
            </div>
            <div className="chips">
              {["ALL", "Cash", "Mix by Yas", "Flooz", "Virement"].map((m) => (
                <button key={m} className={`chip ${modeFilter === m ? "active" : ""}`} onClick={() => setModeFilter(m)}>
                  {m === "ALL" ? "Tous" : m}
                </button>
              ))}
            </div>
            <button className="btn-add" onClick={openAddPayment}>
              <svg viewBox="0 0 24 24" fill="none" stroke="#08201C" strokeWidth="2.4" strokeLinecap="round"><path d="M12 5v14M5 12h14" /></svg>
              Enregistrer un paiement
            </button>
            <button className="btn-add btn-report" onClick={openBilan}>
              <svg viewBox="0 0 24 24" fill="none" stroke="var(--cyan)" strokeWidth="2.4" strokeLinecap="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" /><path d="M14 2v6h6" /><path d="M9 15h6M9 11h2" /></svg>
              Bilan mensuel (PDF)
            </button>
            <div className="export-menu-wrap">
              <button className="btn-add btn-report" onClick={() => setExportPaymentsMenuOpen((v) => !v)}>
                <svg viewBox="0 0 24 24" fill="none" stroke="var(--cyan)" strokeWidth="2.4" strokeLinecap="round"><path d="M12 3v12M7 10l5 5 5-5" /><path d="M4 19h16" /></svg>
                Export ▾
              </button>
              {exportPaymentsMenuOpen && (
                <>
                  <div className="export-backdrop" onClick={() => setExportPaymentsMenuOpen(false)} />
                  <div className="export-menu">
                    <button onClick={exportPaymentsCSV}>📊 CSV</button>
                    <button onClick={exportPaymentsPDF}>📄 PDF</button>
                  </div>
                </>
              )}
            </div>
          </div>

          <div className="table-shell table-scroll">
            <table>
              <thead>
                <tr>
                  <th onClick={() => toggleSortP("clientNom")}>Client</th>
                  <th onClick={() => toggleSortP("montant")}>Montant</th>
                  <th onClick={() => toggleSortP("mode")}>Mode</th>
                  <th onClick={() => toggleSortP("date")}>Date</th>
                  <th>Nouvelle expiration</th>
                  <th>Note</th>
                  <th style={{ textAlign: "right" }}>Gérer</th>
                </tr>
              </thead>
              <tbody>
                {visiblePayments.slice(0, paymentPageSize).map((p) => (
                  <tr key={p.id}>
                    <td className="client-name">{p.clientNom || "—"}</td>
                    <td className="jours pos">{fmtFCFA(p.montant)}</td>
                    <td><span className="badge OK">{p.mode || "—"}</span></td>
                    <td className="exp-date">{fmtDate(p.date)}</td>
                    <td className="exp-date">{p.newExpiration ? fmtDate(p.newExpiration) : "—"}</td>
                    <td className="action-text">{p.note || "—"}</td>
                    <td>
                      <div className="row-actions">
                        <button className="icon-btn" title="Télécharger le reçu (PDF)" onClick={() => downloadPaymentReceipt(p)}>
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" /><path d="M14 2v6h6" /><path d="M12 18v-6" /><path d="M9 15l3 3 3-3" /></svg>
                        </button>
                        <button className="icon-btn" title="Modifier" onClick={() => openEditPayment(p)}>
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" /></svg>
                        </button>
                        <button className="icon-btn del" title="Supprimer" onClick={() => deletePayment(p)}>
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M3 6h18" /><path d="M8 6V4h8v2" /><path d="M19 6l-1 14H6L5 6" /></svg>
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {visiblePayments.length === 0 && <div className="empty">Aucun paiement enregistré pour l'instant.</div>}
            {visiblePayments.length > paymentPageSize && (
              <button className="btn-cancel" style={{ width: "100%", marginTop: 12 }} onClick={() => setPaymentPageSize((n) => n + 50)}>
                Charger plus ({visiblePayments.length - paymentPageSize} restants)
              </button>
            )}
          </div>
        </div>
      )}

      {tab === "complaints" && (
        <div className="view active">
          <div className="toolbar">
            <div style={{ fontSize: 12.5, color: "var(--text-dim)" }}>
              {complaints.length} réclamation(s) au total · {newComplaintsCount} nouvelle(s)
            </div>
            <button className="btn-add btn-report" onClick={exportComplaintsCSV}>
              <svg viewBox="0 0 24 24" fill="none" stroke="var(--cyan)" strokeWidth="2.4" strokeLinecap="round"><path d="M12 3v12M7 10l5 5 5-5" /><path d="M4 19h16" /></svg>
              Export CSV
            </button>
            <button className="btn-add" onClick={() => setNewComplaintModal({ clientNom: "", reason: "", dateDebut: "", description: "" })}>
              + Nouvelle réclamation
            </button>
          </div>
          <div className="chips" style={{ marginBottom: 14 }}>
            {["ALL", "nouveau", "en_cours", "resolu", "archived"].map((f) => (
              <button key={f} className={`chip ${complaintFilter === f ? "active" : ""}`} onClick={() => setComplaintFilter(f)}>
                {f === "ALL" ? "Toutes" : f === "nouveau" ? "Nouveau" : f === "en_cours" ? "En cours" : f === "resolu" ? "Résolu" : "Archivées"}
              </button>
            ))}
          </div>
          {complaints.filter((c) => matchesComplaintFilter(c, complaintFilter)).length === 0 && (
            <div className="empty">Aucune réclamation dans cette catégorie.</div>
          )}
          {[...complaints].filter((c) => matchesComplaintFilter(c, complaintFilter)).sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || "")).slice(0, adminComplaintPageSize).map((c) => (
            <div className="complaint-card" key={c.id}>
              <div className="complaint-top">
                <div className="complaint-client">{c.clientNom}</div>
                <select value={c.status} onChange={(e) => updateComplaintStatusHandler(c.id, e.target.value)} className={`status-select status-${c.status}`}>
                  <option value="nouveau">Nouveau</option>
                  <option value="en_cours">En cours</option>
                  <option value="resolu">Résolu</option>
                </select>
              </div>
              <div className="complaint-reason">{c.reason}</div>
              <div className="complaint-meta">
                {c.dateDebut && <span>Depuis le {fmtDate(c.dateDebut)}</span>}
                {c.localisation && <span> · {c.localisation}</span>}
              </div>

              {c.status !== "resolu" && (
                <div className="approval-row">
                  {c.approvalStatus === "approved" && <span className="approval-badge ok">✓ Accord admin obtenu</span>}
                  {c.approvalStatus === "refused" && <span className="approval-badge refused">✗ Intervention refusée</span>}
                  {c.approvalStatus === "requested" && (
                    <>
                      <span className="approval-badge pending">⏳ Demande d'accord du technicien</span>
                      <button className="btn-add" style={{ padding: "5px 10px", fontSize: 11 }} onClick={() => setInterventionApproval(c, "approved")}>Approuver</button>
                      <button className="btn-cancel" style={{ padding: "5px 10px", fontSize: 11 }} onClick={() => setInterventionApproval(c, "refused")}>Refuser</button>
                    </>
                  )}
                  {(c.approvalStatus === "none" || !c.approvalStatus) && (
                    <button className="btn-add" style={{ padding: "5px 10px", fontSize: 11 }} onClick={() => setInterventionApproval(c, "approved")}>
                      Autoriser l'intervention
                    </button>
                  )}
                </div>
              )}

              {c.latitude && (
                <>
                  <a href={`https://www.google.com/maps?q=${c.latitude},${c.longitude}`} target="_blank" rel="noreferrer" className="gps-view-link complaint-map-link">
                    📍 Voir la position sur la carte
                  </a>
                  {officeLocation && c.approvalStatus === "approved" && (() => {
                    const origin = officeLocation;
                    const distanceKm = haversineKm(origin.lat, origin.lng, c.latitude, c.longitude) * 2;
                    const montant = Math.round(distanceKm * fuelRatePerKm);
                    const already = fuelExpenses.some((f) => f.complaintId === c.id);
                    return (
                      <div className="fuel-estimate">
                        🚗 {distanceKm.toFixed(1)} km (aller-retour, depuis le local) · {fmtFCFA(montant)}
                        {already ? (
                          <span className="fuel-logged">Déjà enregistré</span>
                        ) : (
                          <button className="btn-add" style={{ padding: "5px 10px", fontSize: 11 }} disabled={busyFuelId === c.id} onClick={() => logFuelExpense(c, authUser?.nom || "Technicien", authUser?.id)}>
                            {busyFuelId === c.id ? "Enregistrement..." : "Enregistrer le déplacement"}
                          </button>
                        )}
                      </div>
                    );
                  })()}
                  {officeLocation && c.approvalStatus !== "approved" && (
                    <div className="fuel-estimate fuel-locked">
                      🚗 Déplacement non payé sans accord préalable
                    </div>
                  )}
                </>
              )}
              {c.description && <div className="complaint-desc">{c.description}</div>}
              <div className="complaint-date">{c.createdAt ? new Date(c.createdAt).toLocaleString("fr-FR") : ""}</div>
              {c.technicienComment && (
                <div className="tech-comment-box tech-comment-readonly">
                  <label>Commentaire du technicien</label>
                  <div>{c.technicienComment}</div>
                </div>
              )}
              <div className="complaint-reply-box">
                <input
                  placeholder="Répondre au client..."
                  value={complaintReplyDrafts[c.id] || ""}
                  onChange={(e) => setComplaintReplyDrafts((d) => ({ ...d, [c.id]: e.target.value }))}
                  onKeyDown={(e) => { if (e.key === "Enter") replyToComplaint(c); }}
                />
                <button
                  className="btn-add"
                  style={{ padding: "8px 14px", fontSize: 12 }}
                  disabled={busyComplaintReplyId === c.id || !(complaintReplyDrafts[c.id] || "").trim()}
                  onClick={() => replyToComplaint(c)}
                >
                  {busyComplaintReplyId === c.id ? "Envoi..." : "Répondre"}
                </button>
              </div>
            </div>
          ))}
          {[...complaints].filter((c) => matchesComplaintFilter(c, complaintFilter)).length > adminComplaintPageSize && (
            <button className="btn-cancel" style={{ width: "100%", marginTop: 12 }} onClick={() => setAdminComplaintPageSize((n) => n + 20)}>
              Charger plus ({[...complaints].filter((c) => matchesComplaintFilter(c, complaintFilter)).length - adminComplaintPageSize} restants)
            </button>
          )}
        </div>
      )}

      {tab === "messages" && (
        <div className="view active">
          {!activeThreadClient ? (
            <>
              <div className="chart-card">
                <div className="ctitle">NOUVEAU MESSAGE</div>
                <div className="field">
                  <label>Client</label>
                  <input
                    list="adminMsgClientsList"
                    placeholder="Tape ou choisis un client"
                    autoComplete="off"
                    value={newMsgClientNom}
                    onChange={(e) => setNewMsgClientNom(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Enter") startNewConversation(); }}
                  />
                  <datalist id="adminMsgClientsList">
                    {clients.map((c) => <option key={c.id} value={c.nom} />)}
                  </datalist>
                </div>
                <button className="btn-add" disabled={!newMsgClientNom.trim()} onClick={startNewConversation}>
                  Démarrer la conversation
                </button>
              </div>

              {threads.length === 0 && <div className="empty">Aucun message pour l'instant.</div>}
              {threads.map((t) => (
                <div key={t.nom} className="thread-row" onClick={() => openThreadWithClient(t.nom)}>
                  <div className="thread-name">{t.nom}</div>
                  <div className="thread-preview">{t.last?.body}</div>
                </div>
              ))}
            </>
          ) : (
            <div className="thread-view">
              <button className="btn-cancel" onClick={() => setActiveThreadClient(null)} style={{ marginBottom: 12 }}>← Retour</button>
              <div className="thread-messages">
                {activeThread ? activeThread.msgs.map((m) => (
                  <div key={m.id} className={`msg-bubble ${m.sender === "company" ? "msg-out" : "msg-in"}`}>{m.body}</div>
                )) : <div className="empty">Aucun message avec {activeThreadClient} pour l'instant — écris le premier ci-dessous.</div>}
              </div>
              <div className="thread-input">
                <input placeholder="Écrire un message..." value={adminReplyText} onChange={(e) => setAdminReplyText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && sendAdminReply()} />
                <button className="btn-save" disabled={busyAdminMsg} onClick={sendAdminReply}>{busyAdminMsg ? "Envoi..." : "Envoyer"}</button>
              </div>
            </div>
          )}
        </div>
      )}

      {tab === "tickets" && (
        <div className="view active">
          <div className="toolbar">
            <div style={{ fontSize: 12.5, color: "var(--text-dim)" }}>
              {ticketRequests.length} demande(s) au total · {pendingTicketRequests.length} en attente
            </div>
            <button className="btn-add btn-report" onClick={exportTicketsCSV}>
              <svg viewBox="0 0 24 24" fill="none" stroke="var(--cyan)" strokeWidth="2.4" strokeLinecap="round"><path d="M12 3v12M7 10l5 5 5-5" /><path d="M4 19h16" /></svg>
              Export CSV
            </button>
          </div>

          {ticketRequests.length === 0 && <div className="empty">Aucune demande de tickets pour l'instant.</div>}

          {[...ticketRequests].sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || "")).map((r) => (
            <div className="complaint-card" key={r.id}>
              <div className="complaint-top">
                <div className="complaint-client">{r.clientNom}</div>
                <span className={`badge ${r.status === "pending" ? "ATTENTION" : (r.status === "ready" || r.status === "envoye_manuel") ? "OK" : r.status === "expired" ? "EXPIRE" : "NA"}`}>
                  {r.status === "pending" ? "En attente" : r.status === "ready" ? "Prêt" : r.status === "envoye_manuel" ? "Envoyé" : r.status === "expired" ? "Expiré" : "Livré"}
                </span>
              </div>
              {r.note && <div className="complaint-desc">{r.note}</div>}
              <div className="complaint-date">{r.createdAt ? new Date(r.createdAt).toLocaleString("fr-FR") : ""}</div>

              {r.status === "pending" && (
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 10 }}>
                  <label
                    className="btn-add"
                    style={{ display: "inline-flex", cursor: busyUploadId === r.id ? "wait" : "pointer", opacity: busyUploadId === r.id ? 0.6 : 1 }}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="#08201C" strokeWidth="2.4" strokeLinecap="round"><path d="M12 3v12M7 10l5-5 5 5" /><path d="M4 19h16" /></svg>
                    {busyUploadId === r.id ? "Envoi..." : "Joindre le PDF"}
                    <input
                      type="file"
                      accept="application/pdf"
                      disabled={busyUploadId === r.id}
                      style={{ display: "none" }}
                      onChange={(e) => {
                        const file = e.target.files[0];
                        if (file) uploadTicketFileHandler(r, file);
                        e.target.value = "";
                      }}
                    />
                  </label>
                  <button className="btn-add btn-report" style={{ display: "inline-flex" }} disabled={busyUploadId === r.id} onClick={() => markTicketSentHandler(r)}>
                    ✓ Déjà envoyé
                  </button>
                </div>
              )}
              {r.status === "envoye_manuel" && (
                <div style={{ fontSize: 12, color: "var(--green)", marginTop: 8 }}>✓ Marqué comme déjà envoyé (hors app, ex. WhatsApp).</div>
              )}
              {r.status === "ready" && (
                <div style={{ fontSize: 12, color: "var(--green)", marginTop: 8 }}>✓ {r.fileName} envoyé — en attente que le client le télécharge.</div>
              )}
              {r.status === "delivered" && (
                <div style={{ fontSize: 12, color: "var(--text-faint)", marginTop: 8 }}>Téléchargé par le client · fichier supprimé du stockage.</div>
              )}
              {r.status === "expired" && (
                <div style={{ fontSize: 12, color: "var(--red)", marginTop: 8 }}>Non téléchargé après 45 jours · fichier supprimé automatiquement.</div>
              )}
            </div>
          ))}
        </div>
      )}

      {tab === "fuel" && (
        <div className="view active">
          {isPrincipalAdmin && (() => {
            const { months, monthKeys, encaissements, currentMonth, lignesARegler } = expensesDashboard;
            const cur = months[currentMonth] || { total: 0, paye: 0, impaye: 0, count: 0, cats: {}, items: [] };
            // Total engagé du mois = dépenses enregistrées + lignes récurrentes pas encore réglées.
            const totalMois = cur.total + lignesARegler;
            const impayeMois = cur.impaye + lignesARegler;
            const encaisseMois = encaissements[currentMonth] || 0;
            const solde = encaisseMois - totalMois;
            const selMonth = expenseDashboardMonth || monthKeys[0] || currentMonth;
            const sel = months[selMonth];
            return (
              <div className="chart-card" style={{ marginBottom: 20 }}>
                <div className="ctitle">TABLEAU DE BORD DÉPENSES (ADMIN PRINCIPAL)</div>

                <div style={{ fontSize: 12, color: "var(--text-dim)", fontWeight: 700, marginBottom: 8 }}>CE MOIS-CI</div>
                <div className="stats stats-mini">
                  <div className="stat expire"><div className="n" style={{ color: "var(--red)" }}>{fmtFCFA(totalMois)}</div><div className="l">Dépenses du mois</div></div>
                  <div className="stat ok"><div className="n" style={{ color: "var(--green)" }}>{fmtFCFA(cur.paye)}</div><div className="l">Déjà payées</div></div>
                  <div className="stat attention"><div className="n" style={{ color: "var(--amber)" }}>{fmtFCFA(impayeMois)}</div><div className="l">Impayées{lignesARegler > 0 ? " (lignes incluses)" : ""}</div></div>
                  <div className="stat total"><div className="n" style={{ color: solde >= 0 ? "var(--green)" : "var(--red)" }}>{solde >= 0 ? "+" : ""}{fmtFCFA(solde)}</div><div className="l">Solde du mois · {fmtFCFA(encaisseMois)} encaissés</div></div>
                </div>

                <div style={{ fontSize: 12, color: "var(--text-dim)", fontWeight: 700, margin: "16px 0 8px" }}>PAR CATÉGORIE (MOIS EN COURS)</div>
                {Object.keys(cur.cats).length === 0 && lignesARegler === 0 && <div className="empty">Aucune dépense ce mois-ci.</div>}
                {Object.entries(cur.cats).map(([cat, d]) => (
                  <div key={cat} className="rah-item">
                    <span>{cat}</span>
                    <span style={{ color: "var(--text-faint)", fontSize: 11.5 }}>{d.count} entrée(s)</span>
                    <span className="rah-amount" style={{ color: "var(--cyan)" }}>{fmtFCFA(d.total)}</span>
                  </div>
                ))}
                {lignesARegler > 0 && (
                  <div className="rah-item">
                    <span>Lignes à régler</span>
                    <span style={{ color: "var(--text-faint)", fontSize: 11.5 }}>pas encore payées ce mois</span>
                    <span className="rah-amount" style={{ color: "var(--amber)" }}>{fmtFCFA(lignesARegler)}</span>
                  </div>
                )}

                <div style={{ fontSize: 12, color: "var(--text-dim)", fontWeight: 700, margin: "16px 0 8px" }}>HISTORIQUE PAR MOIS</div>
                {monthKeys.length === 0 ? (
                  <div className="empty">Aucune dépense enregistrée pour l'instant.</div>
                ) : (
                  <>
                    <div className="field" style={{ marginBottom: 12 }}>
                      <select value={selMonth} onChange={(e) => setExpenseDashboardMonth(e.target.value)}>
                        {monthKeys.map((m) => (
                          <option key={m} value={m}>
                            {new Date(m + "-01").toLocaleDateString("fr-FR", { month: "long", year: "numeric" })} — {months[m].count} dépense(s), {fmtFCFA(months[m].total)}
                          </option>
                        ))}
                      </select>
                    </div>
                    {sel && (
                      <div className="scroll-list">
                        {sel.items.map((e, i) => (
                          <div key={i} className="rah-item">
                            <span className="rah-date">{e.date ? fmtDate(e.date) : "—"}</span>
                            <span>{e.cat} · {e.label}</span>
                            <span className="rah-amount" style={{ color: e.paye ? "var(--green)" : "var(--amber)" }}>{fmtFCFA(e.montant)}{e.paye ? "" : " · impayé"}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </div>
            );
          })()}

          <div className="chips" style={{ marginBottom: 14 }}>
            {[...(isPrincipalAdmin ? ["valider"] : []), "carburant", "lignes", "perdiem", "autres"].map((s) => (
              <button key={s} className={`chip ${expenseSubTab === s ? "active" : ""}`} onClick={() => setExpenseSubTab(s)}>
                {s === "valider" ? "À valider" : s === "carburant" ? "Carburant" : s === "lignes" ? "Lignes" : s === "perdiem" ? "Perdiem" : "Autres"}
                {s === "valider" && pendingApprovalsCount > 0 && <span className="tab-badge">{pendingApprovalsCount}</span>}
                {s === "carburant" && unpaidFuelCount > 0 && <span className="tab-badge">{unpaidFuelCount}</span>}
                {s === "perdiem" && unpaidPerdiemCount > 0 && <span className="tab-badge">{unpaidPerdiemCount}</span>}
              </button>
            ))}
          </div>

          {expenseSubTab === "valider" && isPrincipalAdmin && (
            <div className="chart-card">
              <div className="ctitle">DÉPENSES À VALIDER</div>
              <div style={{ fontSize: 12.5, color: "var(--text-dim)", marginBottom: 12 }}>
                Chaque dépense créée par un technicien ou un autre admin attend ta validation. Tant qu'elle n'est pas validée, elle n'est <strong>pas</strong> déduite de la caisse. Un <strong>rejet</strong> la garde en trace (marquée « Rejetée ») sans jamais la déduire.
              </div>
              {pendingApprovals.length === 0 && <div className="empty">Rien à valider. Tout est à jour ✅</div>}
              {pendingApprovals.map((p) => (
                <div key={`${p.type}-${p.id}`} className="versement-row">
                  <div style={{ flex: 1 }}>
                    <div className="versement-main"><b>{fmtFCFA(p.montant)}</b> · {p.label}</div>
                    <div className="versement-sub">{p.createdAt ? fmtDate(p.createdAt) : ""} · en attente de validation</div>
                  </div>
                  <div className="approval-row" style={{ gap: 6 }}>
                    <button className="btn-save" style={{ padding: "6px 12px", fontSize: 12 }} onClick={() => decideExpense(p.type, p.item, "approved")}>Valider</button>
                    <button className="btn-cancel" style={{ padding: "6px 12px", fontSize: 12 }} onClick={() => { const motif = window.prompt(`Motif du rejet de cette dépense de ${fmtFCFA(p.montant)} ? (obligatoire — sera conservé comme trace)`); if (motif === null) return; if (!motif.trim()) { showToast("Le motif de rejet est obligatoire."); return; } decideExpense(p.type, p.item, "rejected", motif.trim()); }}>Rejeter</button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {expenseSubTab === "carburant" && (
            <>
          <div className="chart-card">
            <div className="ctitle">POSITION DU LOCAL</div>
            {officeLocation ? (
              <div style={{ fontSize: 12.5, color: "var(--text-dim)", marginBottom: 10 }}>
                Position enregistrée ✓ ({officeLocation.lat.toFixed(5)}, {officeLocation.lng.toFixed(5)})
              </div>
            ) : (
              <div style={{ fontSize: 12.5, color: "var(--amber)", marginBottom: 10 }}>
                Aucune position enregistrée — le calcul du carburant ne peut pas se faire sans elle.
              </div>
            )}
            <button className="btn-add" style={{ width: "100%", justifyContent: "center" }} onClick={requestCaptureOfficeLocation}>
              📍 {officeLocation ? "Mettre à jour ma position actuelle" : "Utiliser ma position actuelle"}
            </button>
          </div>

          <div className="chart-card">
            <div className="ctitle">TARIF CARBURANT</div>
            <div style={{ fontSize: 12.5, color: "var(--text-dim)", marginBottom: 10 }}>
              Par défaut : {DEFAULT_FUEL_RATE_PER_KM} FCFA/km. Actuel : <strong style={{ color: "var(--cyan)" }}>{fuelRatePerKm} FCFA/km</strong>
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <input
                id="fuelRateInput"
                type="number"
                min="1"
                step="1"
                defaultValue={fuelRatePerKm}
                style={{ width: 100, padding: "10px 10px", borderRadius: 9, border: "2px solid #6B7C99", background: "#2C3B52", color: "#FFFFFF" }}
              />
              <button
                className="btn-add"
                onClick={() => {
                  const input = document.getElementById("fuelRateInput");
                  updateFuelRate(input.value);
                }}
              >
                Enregistrer
              </button>
              {fuelRatePerKm !== DEFAULT_FUEL_RATE_PER_KM && (
                <button className="btn-cancel" onClick={() => updateFuelRate(DEFAULT_FUEL_RATE_PER_KM)}>
                  Revenir à {DEFAULT_FUEL_RATE_PER_KM} F
                </button>
              )}
            </div>
          </div>

          {Object.keys(fuelTotalsByTechnicien).length > 0 && (
            <div className="chart-card">
              <div className="ctitle">TOTAL À PAYER PAR TECHNICIEN</div>
              {Object.entries(fuelTotalsByTechnicien).map(([nom, total]) => (
                <div key={nom} className="rah-item">
                  <span>{nom}</span>
                  <span className="rah-amount">{fmtFCFA(total)}</span>
                  <button className="btn-add" style={{ padding: "6px 12px", fontSize: 11.5 }} onClick={() => markAllFuelExpensesPaid(nom)}>
                    Valider le paiement
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="chart-card">
            <div className="ctitle">DÉPLACEMENTS ENREGISTRÉS ({fuelExpenses.length})</div>
            <div className="chips" style={{ marginBottom: 10 }}>
              <button className={`chip ${fuelStatusFilter === "a_payer" ? "active" : ""}`} onClick={() => setFuelStatusFilter("a_payer")}>
                Impayés{unpaidFuelCount > 0 ? ` (${unpaidFuelCount})` : ""}
              </button>
              <button className={`chip ${fuelStatusFilter === "paye" ? "active" : ""}`} onClick={() => setFuelStatusFilter("paye")}>
                Payés ({fuelExpenses.length - unpaidFuelCount})
              </button>
            </div>
            {(() => {
              const list = fuelExpenses.filter((f) => (fuelStatusFilter === "a_payer" ? f.status === "a_payer" : f.status !== "a_payer"));
              if (list.length === 0) {
                return <div className="empty">{fuelStatusFilter === "a_payer" ? "Aucun déplacement impayé. ✓" : "Aucun déplacement payé pour l'instant."}</div>;
              }
              return (
                <div className="scroll-list">
                  {list.map((f) => (
                    <div key={f.id} className="rah-item">
                      <span className="rah-date">{f.createdAt ? new Date(f.createdAt).toLocaleDateString("fr-FR") : ""}</span>
                      <span>{f.technicienNom} → {f.clientNom} ({f.distanceKm.toFixed(1)} km) <ApprovalTag status={f.approvalStatus} motif={f.rejetMotif} /></span>
                      {f.status === "a_payer" ? (
                        <button className="btn-add" style={{ padding: "5px 10px", fontSize: 11 }} onClick={() => markFuelExpensePaid(f)}>
                          {fmtFCFA(f.montant)} · Marquer payé
                        </button>
                      ) : (
                        <span className="badge OK">{fmtFCFA(f.montant)} · Payé</span>
                      )}
                      {isPrincipalAdmin && (
                        <button className="icon-btn del" title="Supprimer ce déplacement" onClick={() => deleteFuelExpense(f)}>🗑</button>
                      )}
                    </div>
                  ))}
                </div>
              );
            })()}
          </div>
            </>
          )}

          {expenseSubTab === "lignes" && (
            <>
              <div className="chart-card">
                <div className="ctitle">LIGNES DE DÉPENSES RÉCURRENTES</div>
                <div style={{ fontSize: 12.5, color: "var(--text-dim)", marginBottom: 10 }}>
                  Total mensuel déduit du bilan : <strong style={{ color: "var(--red)" }}>{fmtFCFA(lignesTotal)}</strong>
                </div>
                <button className="btn-add" onClick={() => setExpenseLineModal({ editingId: null, nom: "", montant: "", dateExp: "", note: "" })}>
                  + Nouvelle ligne
                </button>
              </div>
              <div className="table-shell client-list-shell table-scroll">
                {expenseLines.length === 0 && <div className="empty">Aucune ligne enregistrée.</div>}
                {[...expenseLines]
                  .sort((a, b) => {
                    const order = { EXPIRE: 0, ATTENTION: 1, OK: 2, NA: 3 };
                    const sa = computeStatus(a.dateExp).statut;
                    const sb = computeStatus(b.dateExp).statut;
                    return (order[sa] ?? 3) - (order[sb] ?? 3);
                  })
                  .map((l) => {
                  const { statut, action } = computeStatus(l.dateExp);
                  const currentMonth = new Date().toISOString().slice(0, 7);
                  const isDueSoon = statut === "ATTENTION" || statut === "EXPIRE";
                  const paidThisMonth = l.lastPaidMonth === currentMonth;
                  return (
                    <div className="client-row" key={l.id}>
                      <div className="client-row-top">
                        <div className="client-row-left">
                          <SignalBars statut={statut} />
                          <span className="client-row-name">{l.nom}</span>
                        </div>
                        <Badge statut={statut} />
                      </div>
                      <div className="client-row-meta">
                        <span className="rah-amount">{fmtFCFA(l.montant)}</span>
                        {l.dateExp && (
                          <>
                            <span className="dot">·</span>
                            <span className="exp-date">{fmtDate(l.dateExp)}</span>
                            <span className="dot">·</span>
                            <span>{action}</span>
                          </>
                        )}
                      </div>
                      {l.note && (
                        <button
                          className="copy-chip"
                          title="Cliquer pour copier"
                          onClick={() => copyToClipboard(l.note)}
                        >
                          📋 {l.note}
                        </button>
                      )}
                      {isDueSoon && (
                        <div className="approval-row" style={{ justifyContent: "flex-start", marginTop: 8 }}>
                          {paidThisMonth ? (
                            <span className="approval-badge ok">✓ Payé ce mois-ci (FAI réglé)</span>
                          ) : (
                            <>
                              <span className="approval-badge pending">⏳ {statut === "EXPIRE" ? "Échéance dépassée — à payer" : "Échéance proche — à payer"}</span>
                              {isPrincipalAdmin && (
                                <button className="btn-add" style={{ padding: "5px 10px", fontSize: 11 }} onClick={() => markExpenseLinePaid(l)}>
                                  Marquer payé
                                </button>
                              )}
                            </>
                          )}
                        </div>
                      )}
                      {l.previousDateExp && isPrincipalAdmin && (!l.paidActionAt || Date.now() - new Date(l.paidActionAt).getTime() <= UNDO_PAYMENT_WINDOW_MS) && (
                        <div className="approval-row" style={{ justifyContent: "flex-start", marginTop: 6 }}>
                          <span style={{ fontSize: 11, color: "var(--text-faint)" }}>Payé par erreur ?</span>
                          <button className="btn-cancel" style={{ padding: "5px 10px", fontSize: 11 }} onClick={() => undoLinePayment(l)}>
                            Annuler ce paiement
                          </button>
                        </div>
                      )}
                      {l.previousDateExp && !isPrincipalAdmin && (
                        <div className="approval-row" style={{ justifyContent: "flex-start", marginTop: 6 }}>
                          <span style={{ fontSize: 11, color: "var(--text-faint)" }}>
                            Pour annuler ce paiement, contacte l'administrateur principal.
                          </span>
                        </div>
                      )}
                      <div className="row-actions">
                        <button
                          className={`icon-btn ${isPrincipalAdmin ? "" : "locked"}`}
                          title={isPrincipalAdmin ? "Modifier" : "Réservé à l'administrateur principal"}
                          onClick={() => {
                            if (!isPrincipalAdmin) { showToast("Si besoin de modification, contacte l'administrateur principal."); return; }
                            setExpenseLineModal({ editingId: l.id, nom: l.nom, montant: l.montant, dateExp: l.dateExp || "", note: l.note || "" });
                          }}
                        >
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" /></svg>
                        </button>
                        <button
                          className={`icon-btn del ${isPrincipalAdmin ? "" : "locked"}`}
                          title={isPrincipalAdmin ? "Supprimer" : "Réservé à l'administrateur principal"}
                          onClick={() => deleteExpenseLine(l)}
                        >
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M3 6h18" /><path d="M8 6V4h8v2" /><path d="M19 6l-1 14H6L5 6" /></svg>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}

          {expenseSubTab === "perdiem" && (
            <>
              <div className="chart-card">
                <div className="ctitle">NOUVEAU PERDIEM</div>
                <div className="field">
                  <label>Personne</label>
                  <input id="perdiemNomInput" list="perdiemUsersList" placeholder="Tape ou choisis un nom" autoComplete="off" />
                  <datalist id="perdiemUsersList">
                    {users.map((u) => <option key={u.id} value={u.nom} />)}
                  </datalist>
                  <div style={{ fontSize: 11, color: "var(--text-faint)", marginTop: 6 }}>
                    Tape pour rechercher, ou clique sur le champ pour voir la liste des comptes enregistrés. Un nom qui correspond exactement à un compte s'y rattache automatiquement.
                  </div>
                </div>
                <div className="field">
                  <label>Montant (FCFA)</label>
                  <input id="perdiemMontantInput" type="number" min="0" placeholder="Ex: 5000" />
                </div>
                <div className="field">
                  <label>Note (optionnel)</label>
                  <input id="perdiemNoteInput" placeholder="Ex: mission du 20/07" />
                </div>
                <button
                  className="btn-add"
                  disabled={busyPerdiem}
                  onClick={() => {
                    const nom = document.getElementById("perdiemNomInput");
                    const montant = document.getElementById("perdiemMontantInput");
                    const note = document.getElementById("perdiemNoteInput");
                    addPerdiem(nom.value, montant.value, note.value);
                    nom.value = ""; montant.value = ""; note.value = "";
                  }}
                >
                  {busyPerdiem ? "Enregistrement..." : "Enregistrer"}
                </button>
              </div>

              {Object.keys(perdiemTotalsByPersonne).length > 0 && (
                <div className="chart-card">
                  <div className="ctitle">TOTAL À PAYER PAR PERSONNE</div>
                  {Object.entries(perdiemTotalsByPersonne).map(([nom, total]) => (
                    <div key={nom} className="rah-item">
                      <span>{nom}</span>
                      <span className="rah-amount">{fmtFCFA(total)}</span>
                      <button className="btn-add" style={{ padding: "6px 12px", fontSize: 11.5 }} onClick={() => markAllPerdiemPaid(nom)}>
                        Valider le paiement
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <div className="chart-card">
                <div className="ctitle">PERDIEM ENREGISTRÉS ({perdiemExpenses.length})</div>
                <div className="chips" style={{ marginBottom: 10 }}>
                  <button className={`chip ${perdiemStatusFilter === "a_payer" ? "active" : ""}`} onClick={() => setPerdiemStatusFilter("a_payer")}>
                    Impayés{unpaidPerdiemCount > 0 ? ` (${unpaidPerdiemCount})` : ""}
                  </button>
                  <button className={`chip ${perdiemStatusFilter === "paye" ? "active" : ""}`} onClick={() => setPerdiemStatusFilter("paye")}>
                    Payés ({perdiemExpenses.length - unpaidPerdiemCount})
                  </button>
                </div>
                {(() => {
                  const list = perdiemExpenses.filter((p) => (perdiemStatusFilter === "a_payer" ? p.status === "a_payer" : p.status !== "a_payer"));
                  if (list.length === 0) {
                    return <div className="empty">{perdiemStatusFilter === "a_payer" ? "Aucun perdiem impayé. ✓" : "Aucun perdiem payé pour l'instant."}</div>;
                  }
                  return (
                <div className="scroll-list">
                {list.map((p) => (
                  <div key={p.id} className="rah-item">
                    <span className="rah-date">{p.createdAt ? new Date(p.createdAt).toLocaleDateString("fr-FR") : ""}</span>
                    <span>{p.personneNom}{p.note ? ` · ${p.note}` : ""} <ApprovalTag status={p.approvalStatus} motif={p.rejetMotif} /></span>
                    {p.status === "a_payer" ? (
                      <button className="btn-add" style={{ padding: "5px 10px", fontSize: 11 }} onClick={() => markPerdiemPaid(p)}>
                        {fmtFCFA(p.montant)} · Marquer payé
                      </button>
                    ) : (
                      <span className="badge OK">{fmtFCFA(p.montant)} · Payé</span>
                    )}
                    <button
                      className={`icon-btn ${canModifyEntry(p.createdAt) ? "" : "locked"}`}
                      title={canModifyEntry(p.createdAt) ? "Modifier" : "Passé 24h — réservé à l'administrateur principal"}
                      onClick={() => {
                        if (!canModifyEntry(p.createdAt)) { showToast("Si besoin de modification, contacte l'administrateur principal."); return; }
                        setPerdiemModal({ editingId: p.id, personneNom: p.personneNom, personneId: p.personneId, montant: p.montant, note: p.note || "" });
                      }}
                    >
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" /></svg>
                    </button>
                    {isPrincipalAdmin && (
                      <button className="icon-btn del" title="Supprimer ce perdiem" onClick={() => deletePerdiemExpense(p)}>🗑</button>
                    )}
                  </div>
                ))}
                </div>
                  );
                })()}
              </div>
            </>
          )}

          {expenseSubTab === "autres" && (
            <>
              <div className="chart-card">
                <div className="ctitle">NOUVELLE DÉPENSE</div>
                <div className="field">
                  <label>Description</label>
                  <input id="otherDescInput" placeholder="Ex: réparation imprimante" />
                </div>
                <div className="field">
                  <label>Montant (FCFA)</label>
                  <input id="otherMontantInput" type="number" min="0" placeholder="Ex: 15000" />
                </div>
                <button
                  className="btn-add"
                  disabled={busyOtherExpense}
                  onClick={() => {
                    const desc = document.getElementById("otherDescInput");
                    const montant = document.getElementById("otherMontantInput");
                    addOtherExpense(desc.value, montant.value);
                    desc.value = ""; montant.value = "";
                  }}
                >
                  {busyOtherExpense ? "Enregistrement..." : "Ajouter"}
                </button>
              </div>

              <div className="chart-card">
                <div className="ctitle">AUTRES DÉPENSES ({otherExpenses.length}) — Total : {fmtFCFA(otherExpensesTotal)}</div>
                {otherExpenses.length === 0 && <div className="empty">Aucune dépense enregistrée.</div>}
                {otherExpenses.length > 0 && (
                <div className="scroll-list">
                {otherExpenses.map((o) => (
                  <div key={o.id} className="rah-item">
                    <span className="rah-date">{o.createdAt ? new Date(o.createdAt).toLocaleDateString("fr-FR") : ""}</span>
                    <span>{o.description} <ApprovalTag status={o.approvalStatus} motif={o.rejetMotif} /></span>
                    <span className="rah-amount" style={o.approvalStatus === "rejected" ? { textDecoration: "line-through", opacity: 0.6 } : undefined}>{fmtFCFA(o.montant)}</span>
                    <button
                      className={`icon-btn ${canModifyEntry(o.createdAt) ? "" : "locked"}`}
                      title={canModifyEntry(o.createdAt) ? "Modifier" : "Passé 24h — réservé à l'administrateur principal"}
                      onClick={() => {
                        if (!canModifyEntry(o.createdAt)) { showToast("Si besoin de modification, contacte l'administrateur principal."); return; }
                        setOtherExpenseModal({ editingId: o.id, description: o.description, montant: o.montant });
                      }}
                    >
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" /></svg>
                    </button>
                    <button className="icon-btn del" title="Supprimer" onClick={() => deleteOtherExpense(o)}>
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M3 6h18" /><path d="M8 6V4h8v2" /><path d="M19 6l-1 14H6L5 6" /></svg>
                    </button>
                  </div>
                ))}
                </div>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {tab === "caisse" && (
        <div className="view active">
          <div className="chips" style={{ marginBottom: 12 }}>
            <button className={`chip ${caisseFilter === "periode" ? "active" : ""}`} onClick={() => setCaisseFilter("periode")}>
              Période en cours{periodeActuelle.depuis ? ` · depuis le ${fmtDate(periodeActuelle.depuis)}` : ""}
            </button>
            <button className={`chip ${caisseFilter === "tout" ? "active" : ""}`} onClick={() => setCaisseFilter("tout")}>
              Tout (depuis le début)
            </button>
          </div>
          {(() => {
            const periode = caisseFilter === "periode";
            const cEncaisse = periode ? periodeActuelle.paiements : caisseData.totalEncaisse;
            const cDepenses = periode ? periodeActuelle.depenses : caisseData.totalDepenses;
            const cVerse = periode ? 0 : caisseData.totalVerse;
            const cReste = periode ? periodeActuelle.net : caisseData.resteAVerser;
            return (
              <div className="stats">
                <div className="stat total"><div className="n">{fmtFCFA(cEncaisse)}</div><div className="l">{periode ? "Encaissé (non versé)" : "Total encaissé"}</div></div>
                <div className="stat expire"><div className="n">{fmtFCFA(cDepenses)}</div><div className="l">{periode ? "Dépenses (période)" : "Dépenses (déduites)"}</div></div>
                <div className="stat ok"><div className="n">{fmtFCFA(cVerse)}</div><div className="l">{periode ? "Versé (période)" : "Déjà versé"}</div></div>
                <div className="stat attention"><div className="n" style={periode && cReste < 0 ? { color: "var(--red)" } : undefined}>{fmtFCFA(cReste)}</div><div className="l">{periode ? "Net de la période" : "Reste à verser"}</div></div>
              </div>
            );
          })()}

          <div className="toolbar">
            <div style={{ fontSize: 12.5, color: "var(--text-dim)" }}>
              Reste à verser = Total des paiements − Déjà versé − Dépenses payées. Les versements ET les dépenses sortent de la caisse. Une dépense ne peut jamais dépasser le total des paiements. La bande jaune dans Paiements est un simple repère visuel de ce que tu as déjà remis.
            </div>
            <button className="btn-add" onClick={() => openVersement()}>+ Enregistrer un versement</button>
          </div>

          <div className="chart-card">
            <div className="ctitle">CALCUL DU RESTE À VERSER</div>
            <div className="caisse-calc">
              <div className="caisse-calc-row"><span>Total encaissé</span><b>{fmtFCFA(caisseData.totalEncaisse)}</b></div>
              <div className="caisse-calc-row neg"><span>− Carburant (payé)</span><b>− {fmtFCFA(caisseData.totalFuel)}</b></div>
              <div className="caisse-calc-row neg"><span>− Perdiem (payé)</span><b>− {fmtFCFA(caisseData.totalPerdiem)}</b></div>
              <div className="caisse-calc-row neg"><span>− Autres dépenses</span><b>− {fmtFCFA(caisseData.totalAutres)}</b></div>
              <div className="caisse-calc-row neg"><span>− Déjà versé</span><b>− {fmtFCFA(caisseData.totalVerse)}</b></div>
              <div className="caisse-calc-row total"><span>Reste à verser</span><b>{fmtFCFA(caisseData.resteAVerser)}</b></div>
            </div>
            <div style={{ fontSize: 11.5, color: "var(--text-faint)", marginTop: 12 }}>
              Les dépenses carburant/perdiem ne baissent la caisse qu'une fois « payées » (remboursées). L'Internet se saisit en « Autre dépense ». La bande jaune dans Paiements ne sert qu'à repérer visuellement ce qui est déjà remis.
            </div>
          </div>

          <div className="chart-card">
            <div className="ctitle">HISTORIQUE DES VERSEMENTS</div>
            {versements.length === 0 && <div className="empty">Aucun versement enregistré.</div>}
            {versements.map((v) => (
              <div key={v.id} className="versement-row">
                <div>
                  <div className="versement-main"><b>{fmtFCFA(v.montant)}</b>{v.versePar ? ` · remis par ${v.versePar}` : ""}</div>
                  <div className="versement-sub">{fmtDate(v.date)}{v.recuPar ? ` · reçu par ${v.recuPar}` : ""}{v.note ? ` · ${v.note}` : ""}</div>
                </div>
                <button className="icon-btn" onClick={() => deleteVersement(v)} title="Supprimer le versement">🗑</button>
              </div>
            ))}
          </div>
        </div>
      )}

      {tab === "bilan" && (
        <div className="view active">
          {/* Sélecteur de portée : période de caisse en cours (défaut) ou un mois */}
          <div className="chips" style={{ marginBottom: 12, alignItems: "center", flexWrap: "wrap" }}>
            <button className={`chip ${bilanScope === "courante" ? "active" : ""}`} onClick={() => setBilanScope("courante")}>
              Période en cours{periodeActuelle.depuis ? ` · depuis le ${fmtDate(periodeActuelle.depuis)}` : ""}
            </button>
            <button className={`chip ${bilanScope === "mois" ? "active" : ""}`} onClick={() => setBilanScope("mois")}>
              Par mois
            </button>
            {bilanScope === "mois" && (
              <select value={bilanMois} onChange={(e) => setBilanMois(e.target.value)}
                style={{ padding: "6px 10px", borderRadius: 8, border: "1px solid var(--line)", background: "var(--bg-card)", color: "var(--text)", fontSize: 13 }}>
                {bilanMoisDispo.map((m) => <option key={m} value={m}>{moisLabel(m)}</option>)}
              </select>
            )}
            <button className="btn-add btn-report" style={{ marginLeft: "auto" }} disabled={busyBilanPdf} onClick={exportBilanCompletPDF}>
              📄 {busyBilanPdf ? "Génération…" : "Exporter en PDF"}
            </button>
          </div>

          {/* Rentabilité */}
          <div className="stats">
            <div className="stat total"><div className="n">{fmtFCFA(bilanComplet.recettes)}</div><div className="l">Recettes (période)</div></div>
            <div className="stat expire"><div className="n">{fmtFCFA(bilanComplet.depenses.total)}</div><div className="l">Dépenses (période)</div></div>
            <div className="stat ok"><div className="n" style={bilanComplet.benefice < 0 ? { color: "var(--red)" } : undefined}>{fmtFCFA(bilanComplet.benefice)}</div><div className="l">Bénéfice net</div></div>
            <div className="stat attention"><div className="n">{bilanComplet.marge}%</div><div className="l">Marge</div></div>
          </div>

          {/* Clients */}
          <div className="stats">
            <div className="stat total"><div className="n">{bilanComplet.clients.total}</div><div className="l">Clients au total</div></div>
            <div className="stat ok"><div className="n">{bilanComplet.clients.nbAJour}</div><div className="l">À jour</div></div>
            <div className="stat expire"><div className="n">{bilanComplet.clients.nbExpire}</div><div className="l">Expirés</div></div>
            <div className="stat attention"><div className="n">{bilanComplet.reabo.taux == null ? "—" : bilanComplet.reabo.taux + "%"}</div><div className="l">Taux de réabonnement</div></div>
          </div>

          {/* Caisse */}
          <div className="chart-card">
            <div className="ctitle">CAISSE (ACTUELLE)</div>
            <div className="caisse-calc">
              <div className="caisse-calc-row"><span>Total encaissé</span><b>{fmtFCFA(bilanComplet.caisse.totalEncaisse)}</b></div>
              <div className="caisse-calc-row neg"><span>− Déjà versé</span><b>− {fmtFCFA(bilanComplet.caisse.totalVerse)}</b></div>
              <div className="caisse-calc-row total"><span>Reste à verser</span><b>{fmtFCFA(bilanComplet.caisse.resteAVerser)}</b></div>
            </div>
          </div>

          {/* Jours offerts (bonus) — information, n'affecte pas la caisse */}
          <div className="chart-card">
            <div className="ctitle">🎁 JOURS OFFERTS (BONUS) · {bilanComplet.bonus.jours} jour{bilanComplet.bonus.jours > 1 ? "s" : ""}</div>
            <div style={{ fontSize: 12.5, color: "var(--text-dim)", marginBottom: 8 }}>
              {bilanComplet.bonus.count} bonus accordé{bilanComplet.bonus.count > 1 ? "s" : ""} sur cette période · n'entre pas dans la caisse.
            </div>
            {bilanComplet.bonus.detail.length === 0 && <div className="empty">Aucun bonus accordé sur cette période.</div>}
            {bilanComplet.bonus.detail.slice(0, 50).map((b, i) => (
              <div key={i} className="rah-item">
                <span>{fmtDate(b.date)} · {b.nom}</span>
                <span>{b.par || "—"}</span>
                <span className="rah-amount">{b.jours} j</span>
              </div>
            ))}
            {bilanComplet.bonus.detail.length > 50 && <div className="empty">… et {bilanComplet.bonus.detail.length - 50} autres.</div>}
          </div>

          {/* Paiements détaillés */}
          <div className="chart-card">
            <div className="ctitle">PAIEMENTS DÉTAILLÉS ({bilanComplet.nbPaiements}) · {fmtFCFA(bilanComplet.recettes)}</div>
            {bilanComplet.paiements.length === 0 && <div className="empty">Aucun paiement sur cette période.</div>}
            {bilanComplet.paiements.slice(0, 100).map((p) => (
              <div key={p.id} className="rah-item">
                <span>{fmtDate(p.date)} · {p.clientNom}</span>
                <span>{p.mode || "—"}</span>
                <span className="rah-amount">{fmtFCFA(p.montant)}</span>
              </div>
            ))}
            {bilanComplet.paiements.length > 100 && <div className="empty">… et {bilanComplet.paiements.length - 100} autres (voir le PDF).</div>}
            {bilanComplet.nbPaiements > 0 && <div style={{ fontSize: 12.5, color: "var(--text-dim)", marginTop: 8 }}>Panier moyen : {fmtFCFA(bilanComplet.panierMoyen)}</div>}
          </div>

          {/* Dépenses détaillées */}
          <div className="chart-card">
            <div className="ctitle">DÉPENSES DÉTAILLÉES · {fmtFCFA(bilanComplet.depenses.total)}</div>
            <div className="caisse-calc" style={{ marginBottom: 10 }}>
              <div className="caisse-calc-row neg"><span>🚗 Carburant ({bilanComplet.depenses.fuelCount})</span><b>{fmtFCFA(bilanComplet.depenses.fuelTotal)}</b></div>
              <div className="caisse-calc-row neg"><span>💰 Perdiem ({bilanComplet.depenses.perdiemCount})</span><b>{fmtFCFA(bilanComplet.depenses.perdiemTotal)}</b></div>
              <div className="caisse-calc-row neg"><span>📡 Lignes Internet ({bilanComplet.depenses.lignesCount})</span><b>{fmtFCFA(bilanComplet.depenses.lignesTotal)}</b></div>
              <div className="caisse-calc-row neg"><span>📦 Autres ({bilanComplet.depenses.autresCount})</span><b>{fmtFCFA(bilanComplet.depenses.autresTotal)}</b></div>
              <div className="caisse-calc-row total"><span>Total dépenses</span><b>{fmtFCFA(bilanComplet.depenses.total)}</b></div>
            </div>
            {bilanComplet.depenses.detail.length === 0 && <div className="empty">Aucune dépense sur cette période.</div>}
            {bilanComplet.depenses.detail.slice(0, 100).map((d, i) => (
              <div key={i} className="rah-item">
                <span>{d.date ? fmtDate(d.date) : "—"} · {({ fuel: "🚗", perdiem: "💰", lignes: "📡", autres: "📦" }[d.cat] || "")} {d.label}</span>
                <span className="rah-amount" style={{ color: "var(--red)" }}>− {fmtFCFA(d.montant)}</span>
              </div>
            ))}
            {bilanComplet.depenses.detail.length > 100 && <div className="empty">… et {bilanComplet.depenses.detail.length - 100} autres (voir le PDF).</div>}
          </div>

          {/* Clients expirés */}
          <div className="chart-card" style={{ borderColor: "var(--red)" }}>
            <div className="ctitle" style={{ color: "var(--red)" }}>
              CLIENTS EXPIRÉS ({bilanComplet.clients.nbExpire}) · manque à gagner estimé {fmtFCFA(bilanComplet.manqueAGagner)}
            </div>
            {bilanComplet.clients.expiredList.length === 0 && <div className="empty">Aucun client expiré. 👍</div>}
            {bilanComplet.clients.expiredList.slice(0, 100).map((c) => (
              <div key={c.id} className="rah-item">
                <span>{c.nom}</span>
                <span className="exp-date">{c.offre || "—"}</span>
                <span className="exp-date">exp. {c.dateExp ? fmtDate(c.dateExp) : "—"}</span>
              </div>
            ))}
            {bilanComplet.clients.expiredList.length > 100 && <div className="empty">… et {bilanComplet.clients.expiredList.length - 100} autres (voir le PDF).</div>}
          </div>
        </div>
      )}

      {tab === "users" && (
        <div className="view active">
          <div className="toolbar">
            <div style={{ fontSize: 12.5, color: "var(--text-dim)" }}>
              Comptes Admin et Technicien — les clients gardent leur code d'accès individuel (fiche client).
            </div>
            <button className="btn-add" onClick={openAddUser}>
              <svg viewBox="0 0 24 24" fill="none" stroke="#08201C" strokeWidth="2.4" strokeLinecap="round"><path d="M12 5v14M5 12h14" /></svg>
              Nouvel utilisateur
            </button>
          </div>

          <div className="table-shell client-list-shell">
            {users.length === 0 && <div className="empty">Aucun utilisateur.</div>}
            {users.map((u) => (
              <div className="client-row" key={u.id}>
                <div className="client-row-top">
                  <div className="client-row-left">
                    <span className="client-row-name">{u.nom}</span>
                    <span className={`badge ${u.role === "admin" ? "OK" : "ATTENTION"}`}>{u.role === "admin" ? "Admin" : "Technicien"}</span>
                    {u.isPrincipal && <span className="badge NA" style={{ color: "var(--cyan)" }}>Principal</span>}
                  </div>
                  <div className="row-actions">
                    {isPrincipalAdmin && u.role === "admin" && u.id !== authUser.id && (
                      <button className="icon-btn" title="Nommer administrateur principal" onClick={() => transferPrincipal(u)}>
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M12 2l2.4 6.6L21 11l-6.6 2.4L12 20l-2.4-6.6L3 11l6.6-2.4Z" /></svg>
                      </button>
                    )}
                    {(isPrincipalAdmin || u.id === authUser.id) && (
                      <button className="icon-btn" title="Modifier" onClick={() => openEditUser(u)}>
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" /></svg>
                      </button>
                    )}
                    <button className="icon-btn del" title="Supprimer" onClick={() => deleteUser(u)}>
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M3 6h18" /><path d="M8 6V4h8v2" /><path d="M19 6l-1 14H6L5 6" /></svg>
                    </button>
                  </div>
                </div>
                <div className="client-row-meta">
                  <span>Code PIN : </span>
                  {(isPrincipalAdmin || u.id === authUser.id) ? (
                    <span style={{ fontWeight: 700, letterSpacing: 2, color: "var(--cyan)" }}>{u.pin}</span>
                  ) : (
                    <span style={{ fontWeight: 700, letterSpacing: 2, color: "var(--text-faint)" }} title="Visible uniquement par l'administrateur principal">••••</span>
                  )}
                </div>
              </div>
            ))}
          </div>

          {isPrincipalAdmin && (
            <div className="chart-card" style={{ borderColor: "var(--red)", marginTop: 20 }}>
              <div className="ctitle" style={{ color: "var(--red)" }}>ZONE DE DANGER</div>
              <div style={{ fontSize: 12, color: "var(--text-dim)", marginBottom: 12, lineHeight: 1.5 }}>
                Réinitialiser l'application supprime définitivement tous les paiements, messages,
                réclamations et demandes de tickets. Les clients et les comptes Admin/Technicien sont
                conservés. Action irréversible. Réservé à l'administrateur principal.
              </div>
              <button className="btn-add" style={{ background: "var(--red)", borderColor: "var(--red)" }} onClick={openResetAppModal}>
                Réinitialiser l'application
              </button>
            </div>
          )}
        </div>
      )}

      {tab === "money" && (
        <MonArgentView authUser={authUser} fuelExpenses={fuelExpenses} perdiemExpenses={perdiemExpenses} />
      )}

      {tab === "historique" && isPrincipalAdmin && (
        <div className="view active">
          <div className="chart-card">
            <div className="ctitle">HISTORIQUE D'ACTIVITÉ</div>
            <div style={{ fontSize: 12.5, color: "var(--text-dim)", marginBottom: 14 }}>
              Trace de toutes les actions sensibles : suppressions (clients, dépenses, lignes…), validations / rejets de dépenses (avec motif), annulations de paiement, versements supprimés, réinitialisations, transferts… Les plus récentes en premier. Réservé à l'administrateur principal.
            </div>
            <input
              className="search-inline"
              placeholder="🔎 Rechercher dans l'historique…"
              value={historiqueSearch}
              onChange={(e) => setHistoriqueSearch(e.target.value)}
              style={{ width: "100%", padding: "10px 14px", borderRadius: 10, background: "var(--bg-card)", border: "1px solid var(--line)", color: "var(--text)", fontFamily: "var(--sans)", fontSize: 13.5, marginBottom: 14 }}
            />
            <div style={{ maxHeight: 560, overflowY: "auto" }}>
              {(() => {
                const q = historiqueSearch.trim().toLowerCase();
                const list = q
                  ? activityLog.filter((e) => `${e.actorNom || ""} ${e.details || ""} ${e.action || ""}`.toLowerCase().includes(q))
                  : activityLog;
                if (list.length === 0) return <div className="empty">{q ? "Aucun résultat." : "Aucune activité enregistrée pour l'instant."}</div>;
                return list.map((e) => (
                  <div key={e.id} className="rah-item" style={{ alignItems: "flex-start" }}>
                    <span className="rah-date">{e.createdAt ? new Date(e.createdAt).toLocaleString("fr-FR") : ""}</span>
                    <span style={{ flex: 1 }}>
                      <strong>{e.actorNom}</strong>{e.actorRole ? ` (${e.actorRole})` : ""} — {e.details || e.action}
                    </span>
                  </div>
                ));
              })()}
            </div>
          </div>
        </div>
      )}

      {tab === "notify" && isPrincipalAdmin && (
        <div className="view active">
          <div className="chart-card">
            <div className="ctitle">ENVOYER UNE NOTIFICATION À TOUS</div>
            <div style={{ fontSize: 11.5, color: "var(--text-faint)", marginBottom: 14 }}>
              Envoyée immédiatement à tous les appareils ayant activé "🔔 Rappels" — le rappel automatique de 8h continue de tourner normalement, sans lien avec ceci.
            </div>
            <div className="field">
              <label>Titre</label>
              <input value={broadcastModal.title} onChange={(e) => setBroadcastModal({ ...broadcastModal, title: e.target.value })} />
            </div>
            <div className="field">
              <label>Message</label>
              <textarea rows={4} placeholder="Ex: Maintenance prévue ce soir de 22h à 23h." value={broadcastModal.body} onChange={(e) => setBroadcastModal({ ...broadcastModal, body: e.target.value })} />
            </div>
            <button className="btn-add" disabled={busyBroadcast || !broadcastModal.body.trim()} onClick={sendBroadcastNotification}>
              {busyBroadcast ? "Envoi..." : "Envoyer à tous"}
            </button>
          </div>
        </div>
      )}

      {tab === "diffusion" && isPrincipalAdmin && (
        <div className="view active">
          <div className="chart-card">
            <div className="ctitle">DIFFUSION — MESSAGE WHATSAPP AUX CLIENTS</div>
            <div style={{ fontSize: 11.5, color: "var(--text-faint)", marginBottom: 14, lineHeight: 1.5 }}>
              Écris un message et choisis à qui l'envoyer. L'envoi se fait <b>progressivement</b> (avec des pauses) pour éviter tout blocage.
              ⚠️ Évite d'envoyer trop souvent à « Tous » : WhatsApp peut bloquer le numéro en cas de spam.
            </div>
            <div className="field">
              <label>Cible</label>
              <select value={diffusionForm.cible} onChange={(e) => setDiffusionForm({ ...diffusionForm, cible: e.target.value })}>
                <option value="tous">Tous les clients</option>
                <option value="expires">Clients expirés</option>
                <option value="bientot">Expire bientôt (0-4 jours)</option>
                <option value="ajour">Clients à jour</option>
                <option value="zone">Par zone</option>
              </select>
            </div>
            {diffusionForm.cible === "zone" && (
              <div className="field">
                <label>Zone (serveur)</label>
                <select value={diffusionForm.zone} onChange={(e) => setDiffusionForm({ ...diffusionForm, zone: e.target.value })}>
                  <option value="">— Choisir une zone —</option>
                  {availableServers.map((s) => <option key={s} value={s}>{s}</option>)}
                </select>
              </div>
            )}
            <div className="field">
              <label>Message</label>
              <textarea rows={5} placeholder="Ex: Cher client, pensez à renouveler votre abonnement WiFi APESPOT. Merci de votre confiance !" value={diffusionForm.message} onChange={(e) => setDiffusionForm({ ...diffusionForm, message: e.target.value })} />
            </div>
            <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, marginBottom: 14, cursor: "pointer" }}>
              <input type="checkbox" checked={diffusionForm.inclureNom} onChange={(e) => setDiffusionForm({ ...diffusionForm, inclureNom: e.target.checked })} />
              Commencer par le nom du client (ex. « Bonjour KOUWODO »)
            </label>
            <div style={{ fontSize: 13, color: "var(--cyan)", marginBottom: 12, fontWeight: 600 }}>
              {diffusionCount} client(s) recevront ce message.
            </div>
            <button className="btn-add" disabled={busyDiffusion || !diffusionForm.message.trim() || diffusionCount === 0 || (diffusionForm.cible === "zone" && !diffusionForm.zone)} onClick={sendDiffusion}>
              {busyDiffusion ? "Envoi en cours..." : `Envoyer à ${diffusionCount} client(s)`}
            </button>
          </div>

          {diffusions.length > 0 && (
            <div className="chart-card" style={{ marginTop: 16 }}>
              <div className="ctitle">DIFFUSIONS RÉCENTES</div>
              {diffusions.map((d) => {
                const pct = d.total ? Math.round(((d.envoyes || 0) / d.total) * 100) : 0;
                const statutTxt = d.statut === "active" ? "En cours" : d.statut === "termine" ? "Terminé" : "Arrêté";
                const statutColor = d.statut === "active" ? "var(--cyan)" : d.statut === "termine" ? "var(--green)" : "var(--text-dim)";
                return (
                  <div key={d.id} style={{ borderTop: "1px solid var(--line)", padding: "10px 0" }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                      <div style={{ fontWeight: 600, fontSize: 13 }}>
                        {CIBLE_LABEL[d.cible] || d.cible}{d.cible === "zone" && d.zone ? ` (${d.zone})` : ""}
                      </div>
                      <div style={{ fontSize: 12, color: statutColor, fontWeight: 600 }}>{statutTxt}</div>
                    </div>
                    <div style={{ fontSize: 12, color: "var(--text-dim)", margin: "4px 0" }}>
                      {d.envoyes || 0}/{d.total ?? "?"} envoyés{d.total ? ` (${pct}%)` : ""} · par {d.cree_par || "—"}
                    </div>
                    <div style={{ fontSize: 12.5, color: "var(--text)", whiteSpace: "pre-wrap", opacity: 0.85 }}>
                      {(d.message || "").slice(0, 120)}{(d.message || "").length > 120 ? "…" : ""}
                    </div>
                    {d.statut === "active" && (
                      <button className="btn-cancel" style={{ marginTop: 8, padding: "4px 14px", fontSize: 12 }} onClick={() => cancelDiffusion(d.id)}>Arrêter</button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {userModal && (
        <div className="overlay show" onClick={(e) => e.target.classList.contains("overlay") && closeUserModal()}>
          <div className="modal">
            <h2>{userModal.editingId ? "Modifier l'utilisateur" : "Nouvel utilisateur"}</h2>
            <div className="field">
              <label>Nom</label>
              <input placeholder="Ex: Jean" value={userModal.nom} onChange={(e) => setUserModal({ ...userModal, nom: e.target.value })} />
            </div>
            <div className="field">
              <label>Rôle</label>
              <select value={userModal.role} onChange={(e) => setUserModal({ ...userModal, role: e.target.value })}>
                <option value="admin">Admin</option>
                <option value="technicien">Technicien</option>
              </select>
            </div>
            <div className="field">
              <label>Numéro WhatsApp (pour les alertes)</label>
              <input
                placeholder="Ex: 90 00 00 00"
                inputMode="tel"
                value={userModal.telephone}
                onChange={(e) => setUserModal({ ...userModal, telephone: e.target.value })}
              />
              <div style={{ fontSize: 11.5, color: "var(--text-dim)", marginTop: 5, lineHeight: 1.4 }}>
                Les alertes (paiements, tickets, réclamations) sont envoyées à ce numéro.
                Laisser vide = cet utilisateur ne reçoit aucune alerte WhatsApp.
              </div>
            </div>
            <div className="field">
              <label>Code PIN</label>
              <div style={{ display: "flex", gap: 8 }}>
                <input
                  style={{ fontFamily: "var(--mono)", letterSpacing: 2, fontWeight: 700 }}
                  value={userModal.pin}
                  onChange={(e) => setUserModal({ ...userModal, pin: e.target.value })}
                />
                <button type="button" className="btn-cancel" style={{ flex: "0 0 auto", padding: "0 14px" }} onClick={() => setUserModal({ ...userModal, pin: generateUserPin() })}>
                  ↻
                </button>
              </div>
            </div>
            <div className="modal-actions">
              <button className="btn-cancel" onClick={closeUserModal}>Annuler</button>
              <button className="btn-save" disabled={busySaveUser} onClick={saveUserModal}>{busySaveUser ? "Enregistrement..." : "Enregistrer"}</button>
            </div>
          </div>
        </div>
      )}

      {deleteClientModal && (
        <div className="overlay show" onClick={(e) => e.target.classList.contains("overlay") && setDeleteClientModal(null)}>
          <div className="modal">
            <h2>Supprimer "{deleteClientModal.client.nom}" ?</h2>
            <div style={{ fontSize: 12.5, color: "var(--red)", marginBottom: 16, lineHeight: 1.5 }}>
              Cette action supprime aussi définitivement son historique (paiements, messages, réclamations, demandes de tickets) et est irréversible.
            </div>
            <div style={{ fontSize: 12, color: "var(--text-dim)", marginBottom: 8 }}>
              Pour confirmer, tape ce code :
            </div>
            <div style={{ fontFamily: "var(--mono)", fontSize: 24, fontWeight: 700, letterSpacing: 4, color: "var(--red)", textAlign: "center", marginBottom: 16 }}>
              {deleteClientModal.code}
            </div>
            <div className="field">
              <input
                autoFocus
                placeholder="Code"
                style={{ textAlign: "center", fontFamily: "var(--mono)", fontSize: 18, letterSpacing: 2 }}
                value={deleteClientModal.input}
                onChange={(e) => setDeleteClientModal({ ...deleteClientModal, input: e.target.value })}
                onKeyDown={(e) => { if (e.key === "Enter" && deleteClientModal.input === deleteClientModal.code) confirmDeleteClient(); }}
              />
            </div>
            <div className="modal-actions">
              <button className="btn-cancel" onClick={() => setDeleteClientModal(null)}>Annuler</button>
              <button
                className="btn-save"
                style={{ background: "var(--red)", borderColor: "var(--red)" }}
                disabled={deleteClientModal.input !== deleteClientModal.code}
                onClick={confirmDeleteClient}
              >
                Supprimer définitivement
              </button>
            </div>
          </div>
        </div>
      )}

      {rejectPaymentModal && (
        <div className="overlay show" onClick={(e) => e.target.classList.contains("overlay") && setRejectPaymentModal(null)}>
          <div className="modal">
            <h2>Refuser la demande de "{rejectPaymentModal.request.clientNom}" ?</h2>
            <div style={{ fontSize: 12.5, color: "var(--text-dim)", marginBottom: 16 }}>
              {fmtFCFA(rejectPaymentModal.request.montant)} · {rejectPaymentModal.request.mode}
            </div>
            <div className="field">
              <label>Motif du refus (envoyé au client)</label>
              <textarea
                autoFocus
                rows={3}
                placeholder="Ex: référence introuvable, montant incorrect..."
                value={rejectPaymentModal.reason}
                onChange={(e) => setRejectPaymentModal({ ...rejectPaymentModal, reason: e.target.value })}
              />
            </div>
            <div className="modal-actions">
              <button className="btn-cancel" onClick={() => setRejectPaymentModal(null)}>Annuler</button>
              <button
                className="btn-save"
                style={{ background: "var(--red)", borderColor: "var(--red)" }}
                disabled={!rejectPaymentModal.reason.trim()}
                onClick={confirmRejectPaymentRequest}
              >
                Refuser et notifier
              </button>
            </div>
          </div>
        </div>
      )}

      {resetAppModal && (
        <div className="overlay show" onClick={(e) => e.target.classList.contains("overlay") && setResetAppModal(null)}>
          <div className="modal">
            <h2>Réinitialiser l'application ?</h2>
            <div style={{ fontSize: 12.5, color: "var(--red)", marginBottom: 16, lineHeight: 1.5 }}>
              Tous les paiements, messages, réclamations et demandes de tickets seront supprimés
              définitivement, pour tout le monde. Les clients et les comptes Admin/Technicien restent
              intacts. Cette action est irréversible.
            </div>
            <div style={{ fontSize: 12, color: "var(--text-dim)", marginBottom: 8 }}>
              Pour confirmer, tape ce code :
            </div>
            <div style={{ fontFamily: "var(--mono)", fontSize: 24, fontWeight: 700, letterSpacing: 4, color: "var(--red)", textAlign: "center", marginBottom: 16 }}>
              {resetAppModal.code}
            </div>
            <div className="field">
              <input
                autoFocus
                placeholder="Code"
                style={{ textAlign: "center", fontFamily: "var(--mono)", fontSize: 18, letterSpacing: 2 }}
                value={resetAppModal.input}
                onChange={(e) => setResetAppModal({ ...resetAppModal, input: e.target.value })}
                onKeyDown={(e) => { if (e.key === "Enter" && resetAppModal.input === resetAppModal.code) confirmResetApplication(); }}
              />
            </div>
            <div className="modal-actions">
              <button className="btn-cancel" onClick={() => setResetAppModal(null)}>Annuler</button>
              <button
                className="btn-save"
                style={{ background: "var(--red)", borderColor: "var(--red)" }}
                disabled={resetAppModal.input !== resetAppModal.code}
                onClick={confirmResetApplication}
              >
                Tout réinitialiser
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmWaModal && (
        <div className="overlay show" style={{ zIndex: 65 }} onClick={(e) => e.target.classList.contains("overlay") && setConfirmWaModal(null)}>
          <div className="modal">
            <h2>{confirmWaModal.titre}</h2>
            <div style={{ fontSize: 12.5, color: "var(--text-dim)", marginBottom: 8 }}>
              À : <strong>{confirmWaModal.nom}</strong> · ce message sera envoyé automatiquement par WhatsApp.
            </div>
            <div style={{ background: "var(--bg-panel)", border: "1px solid var(--line)", borderRadius: 8, padding: 12, fontSize: 13, lineHeight: 1.5, whiteSpace: "pre-wrap", maxHeight: 220, overflowY: "auto", marginBottom: 16 }}>
              {confirmWaModal.message}
            </div>
            <div className="modal-actions">
              <button className="btn-cancel" onClick={() => setConfirmWaModal(null)}>Annuler</button>
              <button className="btn-save" onClick={confirmerEtEnvoyer}>Envoyer</button>
            </div>
          </div>
        </div>
      )}


      {expenseLineModal && (
        <div className="overlay show" onClick={(e) => e.target.classList.contains("overlay") && setExpenseLineModal(null)}>
          <div className="modal">
            <h2>{expenseLineModal.editingId ? "Modifier la ligne" : "Nouvelle ligne"}</h2>
            <div className="field">
              <label>Nom</label>
              <input placeholder="Ex: Abonnement Fibre Togocom" value={expenseLineModal.nom} onChange={(e) => setExpenseLineModal({ ...expenseLineModal, nom: e.target.value })} />
            </div>
            <div className="field">
              <label>Montant mensuel (FCFA)</label>
              <input type="number" min="0" placeholder="Ex: 25000" value={expenseLineModal.montant} onChange={(e) => setExpenseLineModal({ ...expenseLineModal, montant: e.target.value })} />
            </div>
            <div className="field">
              <label>Date d'échéance (optionnel)</label>
              <DatePickerInput value={expenseLineModal.dateExp} onChange={(e) => setExpenseLineModal({ ...expenseLineModal, dateExp: e.target.value })} />
            </div>
            <div className="field">
              <label>Note (optionnel)</label>
              <input placeholder="Ex: numéro de compte, référence..." value={expenseLineModal.note} onChange={(e) => setExpenseLineModal({ ...expenseLineModal, note: e.target.value })} />
            </div>
            <div className="modal-actions">
              <button className="btn-cancel" onClick={() => setExpenseLineModal(null)}>Annuler</button>
              <button className="btn-save" disabled={busySaveExpenseLine} onClick={() => saveExpenseLine(expenseLineModal)}>{busySaveExpenseLine ? "Enregistrement..." : "Enregistrer"}</button>
            </div>
          </div>
        </div>
      )}

      {perdiemModal && (
        <div className="overlay show" onClick={(e) => e.target.classList.contains("overlay") && setPerdiemModal(null)}>
          <div className="modal">
            <h2>Modifier le perdiem</h2>
            <div className="field">
              <label>Personne</label>
              <input list="perdiemUsersList" value={perdiemModal.personneNom} onChange={(e) => setPerdiemModal({ ...perdiemModal, personneNom: e.target.value })} autoComplete="off" />
            </div>
            <div className="field">
              <label>Montant (FCFA)</label>
              <input type="number" min="0" value={perdiemModal.montant} onChange={(e) => setPerdiemModal({ ...perdiemModal, montant: e.target.value })} />
            </div>
            <div className="field">
              <label>Note (optionnel)</label>
              <input value={perdiemModal.note} onChange={(e) => setPerdiemModal({ ...perdiemModal, note: e.target.value })} />
            </div>
            <div className="modal-actions">
              <button className="btn-cancel" onClick={() => setPerdiemModal(null)}>Annuler</button>
              <button className="btn-save" onClick={savePerdiemEdit}>Enregistrer</button>
            </div>
          </div>
        </div>
      )}

      {otherExpenseModal && (
        <div className="overlay show" onClick={(e) => e.target.classList.contains("overlay") && setOtherExpenseModal(null)}>
          <div className="modal">
            <h2>Modifier la dépense</h2>
            <div className="field">
              <label>Description</label>
              <input value={otherExpenseModal.description} onChange={(e) => setOtherExpenseModal({ ...otherExpenseModal, description: e.target.value })} />
            </div>
            <div className="field">
              <label>Montant (FCFA)</label>
              <input type="number" min="0" value={otherExpenseModal.montant} onChange={(e) => setOtherExpenseModal({ ...otherExpenseModal, montant: e.target.value })} />
            </div>
            <div className="modal-actions">
              <button className="btn-cancel" onClick={() => setOtherExpenseModal(null)}>Annuler</button>
              <button className="btn-save" onClick={saveOtherExpenseEdit}>Enregistrer</button>
            </div>
          </div>
        </div>
      )}

      <footer>Les données sont enregistrées automatiquement sur cet appareil · calcul des jours restants en temps réel</footer>

      {/* ---- Client modal ---- */}
      <ClientFormModal clientModal={clientModal} setClientModal={setClientModal} closeClientModal={closeClientModal} saveClientModal={saveClientModal} busySaveClient={busySaveClient} serveursExistants={[...new Set((clients || []).map((c) => (c.serveur || "").trim()).filter(Boolean))].sort()} />


      <PositionDialogs posConfirm={posConfirm} setPosConfirm={setPosConfirm} posThanks={posThanks} setPosThanks={setPosThanks} />
      <NewComplaintModal newComplaintModal={newComplaintModal} setNewComplaintModal={setNewComplaintModal} clients={clients} saveNewComplaint={saveNewComplaint} />

      {/* ---- Payment modal ---- */}
      {paymentModal && (
        <div className="overlay show" style={{ zIndex: 65 }} onClick={(e) => e.target.classList.contains("overlay") && closePaymentModal()}>
          <div className="modal">
            <h2>{paymentModal.editingId ? "Modifier le paiement" : pendingRequestId ? "Valider la demande de paiement" : "Enregistrer un paiement"}</h2>
            <div className="field">
              <label>Client</label>
              <input
                list="clientNamesList"
                placeholder="Nom du client"
                value={paymentModal.clientNom}
                onChange={(e) => onPaymentClientNameChange(e.target.value)}
              />
              <datalist id="clientNamesList">
                {clients.map((c) => <option key={c.id} value={c.nom} />)}
              </datalist>
            </div>
            <div className="field">
              <label>Montant (FCFA)</label>
              <input type="number" min="0" step="1" placeholder="Ex: 10000" value={paymentModal.montant} onChange={(e) => setPaymentModal({ ...paymentModal, montant: e.target.value })} />
            </div>
            <div className="field">
              <label>Mode de paiement</label>
              <select value={paymentModal.mode} onChange={(e) => setPaymentModal({ ...paymentModal, mode: e.target.value })}>
                <option value="Cash">Cash</option>
                <option value="Mix by Yas">Mix by Yas</option>
                <option value="Flooz">Flooz</option>
                <option value="Virement">Virement</option>
                <option value="Autre">Autre</option>
              </select>
            </div>
            <div className="field">
              <label>Date du paiement</label>
              <DatePickerInput value={paymentModal.date} onChange={(e) => setPaymentModal({ ...paymentModal, date: e.target.value })} />
            </div>
            <div className="field">
              <label>Nouvelle date d'expiration WiFi</label>
              <DatePickerInput value={paymentModal.newExpiration} onChange={(e) => setPaymentModal({ ...paymentModal, newExpiration: e.target.value })} />
            </div>
            <div className="field">
              <label>Référence / note (optionnel)</label>
              <textarea placeholder="Ex: référence Flooz/Mix by Yas, ou renouvellement 30 jours" value={paymentModal.note} onChange={(e) => setPaymentModal({ ...paymentModal, note: e.target.value })} />
            </div>
            <div className="modal-actions">
              <button className="btn-cancel" onClick={closePaymentModal}>Annuler</button>
              <button
                className="btn-save"
                disabled={busySavePayment}
                onClick={() => {
                  if (!paymentModal.clientNom.trim()) return showToast("Le nom du client est requis.");
                  if (!paymentModal.montant || Number(paymentModal.montant) <= 0) return showToast("Le montant doit être supérieur à 0.");
                  if (!paymentModal.date) return showToast("La date du paiement est requise.");
                  setPaymentConfirmOpen(true);
                }}
              >
                {busySavePayment ? "Enregistrement..." : "Enregistrer"}
              </button>
            </div>
          </div>
        </div>
      )}

      {paymentConfirmOpen && paymentModal && (
        <div className="overlay show" style={{ zIndex: 70 }} onClick={(e) => e.target.classList.contains("overlay") && setPaymentConfirmOpen(false)}>
          <div className="modal renew-confirm-modal">
            <h2 style={{ color: "#FFFFFF", fontWeight: 700 }}>Confirmer le paiement de "{paymentModal.clientNom}"</h2>
            <div className="renew-confirm-box">
              {fmtFCFA(Number(paymentModal.montant))} · {paymentModal.mode}
              {paymentModal.newExpiration && (
                <>
                  <br />Nouvelle échéance : <strong>{fmtDate(paymentModal.newExpiration)}</strong>
                </>
              )}
            </div>
            <div className="modal-actions">
              <button className="btn-cancel" onClick={() => setPaymentConfirmOpen(false)}>Annuler</button>
              <button
                className="btn-save"
                style={{ background: "var(--green)", borderColor: "var(--green)", color: "#0E1520" }}
                disabled={busySavePayment}
                onClick={async () => {
                  setPaymentConfirmOpen(false);
                  await savePaymentModal();
                }}
              >
                {busySavePayment ? "Enregistrement..." : "Confirmer"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ---- Row-actions sheet (WhatsApp / Modifier / Supprimer) ---- */}
      {rowActionsClient && (
        <div className="overlay show" onClick={(e) => e.target.classList.contains("overlay") && (setRowActionsClient(null), setBonusStep(null), setBonusAmount(""))}>
          <div className="modal row-actions-modal">
            <h2>{rowActionsClient.nom}</h2>
            <div className="row-actions-sub">{rowActionsClient.offre || "Sans offre"} · Expire le {fmtDate(rowActionsClient.dateExp)}</div>
            {(() => {
              const rp = clientScheduledReact(rowActionsClient);
              if (!rp) return null;
              return (
                <div style={{ background: "rgba(62,216,195,0.12)", border: "1px solid rgba(62,216,195,0.45)", borderRadius: 10, padding: "8px 12px", margin: "10px 0 2px", fontSize: 12.5, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <span>📅 Réactivation programmée le <b>{fmtDate(rp.datePrevue)}</b> · {fmtFCFA(rp.montant)} ({rp.mode})</span>
                  <button onClick={() => cancelReactProg(rp.id, rowActionsClient.nom)} style={{ marginLeft: "auto", background: "transparent", border: "1px solid #e4572e", color: "#e4572e", borderRadius: 8, padding: "3px 10px", fontSize: 12, cursor: "pointer" }}>Annuler</button>
                </div>
              );
            })()}
            <div className="row-actions-history">
              {(() => {
                const nom = rowActionsClient.nom.trim().toLowerCase();
                const history = payments
                  .filter((p) => (p.clientNom || "").trim().toLowerCase() === nom)
                  .sort((a, b) => (b.date || "").localeCompare(a.date || ""));
                return (
                  <>
                    <div className="rah-title">Historique des paiements{history.length ? ` (${history.length})` : ""}</div>
                    {history.length === 0 && <div className="rah-empty">Aucun paiement enregistré pour ce client.</div>}
                    {history.map((p) => (
                      <div className="rah-item" key={p.id}>
                        <span className="rah-date">{fmtDate(p.date)}</span>
                        <span>{p.mode || "—"}</span>
                        <span className="rah-amount">{fmtFCFA(p.montant)}</span>
                      </div>
                    ))}
                  </>
                );
              })()}
            </div>
            <div className="row-actions-list">
              <button className="row-action-btn wa" onClick={() => { const c = rowActionsClient; setRowActionsClient(null); if (relanceSansModele(c)) { showToast(!c.dateExp ? `Pas de relance pour « ${c.nom} » : date d'expiration manquante.` : `Pas de relance pour « ${c.nom} » : à J-3 aucun message n'est envoyé (règle APESPOT).`); return; } demanderEnvoiWhatsApp({ titre: "Envoyer la relance ?", nom: c.nom, telephone: c.telephone, message: buildWaMessage(c), contexte: "relance", onAfter: () => marquerRelance(c) }); }}>
                <WhatsAppIcon />
                Envoyer sur WhatsApp
              </button>
              <button
                className={`row-action-btn ${isPrincipalAdmin ? "" : "locked"}`}
                title={isPrincipalAdmin ? "" : "Réservé à l'administrateur principal"}
                onClick={() => {
                  if (!isPrincipalAdmin) { showToast("Si besoin de modification, contacte l'administrateur principal."); return; }
                  const c = rowActionsClient; setRowActionsClient(null); openEditClient(c);
                }}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" /></svg>
                Modifier
              </button>
              <button
                className={`row-action-btn ${canRenewClient(rowActionsClient) ? "" : "locked"}`}
                title={canRenewClient(rowActionsClient) ? "" : `Réessaie dans ${renewCooldownMinutesLeft(rowActionsClient)} min, ou contacte l'administrateur principal`}
                onClick={() => {
                  if (!canRenewClient(rowActionsClient)) {
                    showToast(`Attends encore ${renewCooldownMinutesLeft(rowActionsClient)} min avant de réabonner à nouveau, ou contacte l'administrateur principal.`);
                    return;
                  }
                  // Garde-fou 1h-24h : si le client vient d'être réabonné, on demande
                  // confirmation (qui / quand) avant de refaire l'abonnement.
                  const garde = renewGuardMessage(rowActionsClient);
                  if (garde && !window.confirm(garde)) return;
                  const previewDate = computeRenewedExpiration(rowActionsClient.dateExp);
                  setPaymentModal({
                    editingId: null,
                    clientNom: rowActionsClient.nom,
                    montant: "",
                    mode: "Cash",
                    date: new Date().toISOString().slice(0, 10),
                    newExpiration: previewDate,
                    note: "",
                    _fromRenewal: true,
                  });
                }}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M21 2v6h-6" /><path d="M3 12a9 9 0 0 1 15-6.7L21 8" /><path d="M3 22v-6h6" /><path d="M21 12a9 9 0 0 1-15 6.7L3 16" /></svg>
                Réabonné
              </button>

              {authUser?.role === "admin" && !clientScheduledReact(rowActionsClient) && (
                <button className="row-action-btn" onClick={() => { const c = rowActionsClient; setRowActionsClient(null); openReactProg(c); }}>
                  📅 Programmer une réactivation
                </button>
              )}

              <button className="row-action-btn" onClick={() => requestCaptureClientLocationDirect(rowActionsClient)}>
                📍 {rowActionsClient.latitude != null ? "Mettre à jour la position" : "Enregistrer la position du client"}
              </button>

              {bonusStep === null && (
                <button className="row-action-btn" onClick={() => setBonusStep("unit")}>
                  🎁 Bonus
                </button>
              )}
              {bonusStep === "unit" && (
                <div className="bonus-unit-row">
                  <button className="row-action-btn" onClick={() => setBonusStep({ unit: "jour" })}>Jour</button>
                  <button className="row-action-btn" onClick={() => setBonusStep({ unit: "semaine" })}>Semaine</button>
                  <button className="row-action-btn" onClick={() => setBonusStep({ unit: "mois" })}>Mois</button>
                </div>
              )}
              {bonusStep && typeof bonusStep === "object" && (
                <div className="bonus-amount-row">
                  <input
                    type="number"
                    min="1"
                    autoFocus
                    placeholder={`Nombre de ${bonusStep.unit}(s)`}
                    value={bonusAmount}
                    onChange={(e) => setBonusAmount(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Enter") applyBonus(rowActionsClient, bonusStep.unit, bonusAmount); }}
                  />
                  <button className="btn-add" onClick={() => applyBonus(rowActionsClient, bonusStep.unit, bonusAmount)}>Valider</button>
                  <button className="btn-cancel" onClick={() => { setBonusStep(null); setBonusAmount(""); }}>Annuler</button>
                </div>
              )}

              {rowActionsClient.previousDateExp && isPrincipalAdmin && (!rowActionsClient.renewedAt || Date.now() - new Date(rowActionsClient.renewedAt).getTime() <= UNDO_PAYMENT_WINDOW_MS) && (
                <button className="row-action-btn" onClick={async () => {
                  const restored = await undoClientRenewal(rowActionsClient);
                  if (restored) setRowActionsClient(restored);
                }}>
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M3 6h18" /><path d="M3 12h18" /><path d="M3 18h18" /></svg>
                  Annuler le réabonnement
                </button>
              )}
              <button
                className={`row-action-btn del ${isPrincipalAdmin ? "" : "locked"}`}
                title={isPrincipalAdmin ? "" : "Réservé à l'administrateur principal"}
                onClick={() => { const c = rowActionsClient; setRowActionsClient(null); deleteClient(c); }}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M3 6h18" /><path d="M8 6V4h8v2" /><path d="M19 6l-1 14H6L5 6" /></svg>
                Supprimer
              </button>
            </div>
            <button className="btn-cancel" style={{ width: "100%", marginTop: 14 }} onClick={() => { setRowActionsClient(null); setBonusStep(null); setBonusAmount(""); }}>Fermer</button>
          </div>
        </div>
      )}

      {/* ---- Programmer une réactivation (réabonnement automatique à une date future) ---- */}
      {reactProgModal && (
        <div className="overlay show" onClick={(e) => e.target.classList.contains("overlay") && setReactProgModal(null)}>
          <div className="modal">
            <h2>📅 Programmer une réactivation</h2>
            <div style={{ fontSize: 13, color: "var(--text-faint)", marginBottom: 14, lineHeight: 1.5 }}>
              <b>{reactProgModal.clientNom}</b> sera réactivé <b>automatiquement</b> à la date choisie (vers 4h du matin) : abonnement prolongé d'1 mois, montant enregistré dans la caisse ce jour-là, et message de confirmation envoyé au client sur WhatsApp.
            </div>
            <div className="field">
              <label>Date de réactivation</label>
              <input
                type="date"
                value={reactProgModal.datePrevue}
                min={new Date(Date.now() + 86400000).toISOString().slice(0, 10)}
                onChange={(e) => setReactProgModal({ ...reactProgModal, datePrevue: e.target.value })}
              />
            </div>
            <div className="field">
              <label>Montant (FCFA)</label>
              <input
                type="number" min="0" step="1" placeholder="Ex: 10000"
                value={reactProgModal.montant}
                onChange={(e) => setReactProgModal({ ...reactProgModal, montant: e.target.value })}
              />
            </div>
            <div className="field">
              <label>Mode de paiement</label>
              <select value={reactProgModal.mode} onChange={(e) => setReactProgModal({ ...reactProgModal, mode: e.target.value })}>
                <option value="Cash">Cash</option>
                <option value="Mix by Yas">Mix by Yas</option>
                <option value="Flooz">Flooz</option>
              </select>
            </div>
            <div style={{ display: "flex", gap: 10, marginTop: 16 }}>
              <button className="btn-cancel" style={{ flex: 1 }} onClick={() => setReactProgModal(null)}>Annuler</button>
              <button className="btn-add" style={{ flex: 1 }} onClick={saveReactProg}>Programmer</button>
            </div>
          </div>
        </div>
      )}

      {/* ---- Relance groupée (bulk WhatsApp) ---- */}
      {bulkOpen && (
        <div className="overlay show" onClick={(e) => e.target.classList.contains("overlay") && closeBulk()}>
          <div className="modal">
            <h2>Relance groupée</h2>
            <div style={{ fontSize: 12.5, color: "var(--text-dim)", marginBottom: 14 }}>
              {bulkQueue.length} client(s) à relancer{bulkSkippedNoPhone > 0 ? ` · ${bulkSkippedNoPhone} sans numéro (ignorés)` : ""}
            </div>
            {bulkIndex >= bulkQueue.length ? (
              <div style={{ textAlign: "center", padding: "24px 0", color: "var(--text-dim)", fontSize: 13 }}>
                Tous les clients ont été traités 🎉
              </div>
            ) : (
              <>
                <div style={{ padding: 14, border: "1px solid var(--line)", borderRadius: 10 }}>
                  <div style={{ fontWeight: 700, fontSize: 14 }}>{bulkQueue[bulkIndex].nom}</div>
                  <div style={{ fontSize: 12, color: "var(--text-dim)", marginTop: 4 }}>
                    <span className={`badge ${bulkQueue[bulkIndex].statut}`}>{bulkQueue[bulkIndex].statut}</span> · Expire le {fmtDate(bulkQueue[bulkIndex].dateExp)}
                  </div>
                </div>
                <div style={{ textAlign: "center", fontSize: 11.5, color: "var(--text-faint)", marginTop: 10 }}>
                  Client {bulkIndex + 1} / {bulkQueue.length}
                </div>
              </>
            )}
            <div className="modal-actions">
              <button className="btn-cancel" onClick={bulkSkipCurrent} style={{ display: bulkIndex >= bulkQueue.length ? "none" : undefined }}>Passer</button>
              <button className="btn-save" onClick={bulkSendCurrent} style={{ display: bulkIndex >= bulkQueue.length ? "none" : undefined }}>Envoyer</button>
            </div>
            <button className="btn-cancel" style={{ width: "100%", marginTop: 10 }} onClick={closeBulk}>Fermer</button>
          </div>
        </div>
      )}

      {/* ---- Bilan mensuel (printable report) ---- */}
      {versementModal && (
        <div className="overlay show" onClick={(e) => e.target.classList.contains("overlay") && setVersementModal(null)}>
          <div className="modal">
            <h2 style={{ color: "#FFFFFF", fontWeight: 700 }}>Enregistrer un versement</h2>
            <div style={{ fontSize: 11.5, color: "var(--text-faint)", marginBottom: 14 }}>
              L'argent remis à l'administration (ou déposé). Ça fait baisser le « reste à verser » de la caisse.
            </div>
            <div className="field">
              <label>Montant versé (F)</label>
              <input type="number" inputMode="numeric" min="0" value={versementModal.montant} onChange={(e) => setVersementModal((m) => ({ ...m, montant: e.target.value }))} placeholder="0" />
            </div>
            <div className="field">
              <label>Date du versement</label>
              <DatePickerInput id="versement-date" value={versementModal.date} onChange={(e) => setVersementModal((m) => ({ ...m, date: e.target.value }))} />
            </div>
            <div className="field">
              <label>Remis par (optionnel)</label>
              <input type="text" value={versementModal.remisPar} onChange={(e) => setVersementModal((m) => ({ ...m, remisPar: e.target.value }))} placeholder="Nom de la personne qui remet l'argent" />
            </div>
            <div className="field">
              <label>Reçu par (optionnel)</label>
              <input type="text" value={versementModal.recuPar} onChange={(e) => setVersementModal((m) => ({ ...m, recuPar: e.target.value }))} placeholder="Ex. Administrateur principal" />
            </div>
            <div className="field">
              <label>Note (optionnel)</label>
              <input type="text" value={versementModal.note} onChange={(e) => setVersementModal((m) => ({ ...m, note: e.target.value }))} placeholder="Ex. espèces, dépôt banque…" />
            </div>
            <div className="modal-actions">
              <button className="btn-cancel" onClick={() => setVersementModal(null)}>Annuler</button>
              <button className="btn-save" onClick={saveVersement} disabled={busyVersement}>{busyVersement ? "Enregistrement…" : "Enregistrer"}</button>
            </div>
          </div>
        </div>
      )}

      {bilanOpen && (
        <div className="overlay show" onClick={(e) => e.target.classList.contains("overlay") && closeBilan()}>
          <div className="modal bilan-modal">
            <div className="bilan-toolbar no-print">
              <h2 style={{ margin: 0 }}>Bilan comptable mensuel</h2>
              <div className="bilan-toolbar-actions">
                <input type="month" value={bilanMonth} onChange={(e) => e.target.value && setBilanMonth(e.target.value)} />
                <button className="btn-cancel" onClick={closeBilan}>Fermer</button>
                <button className="btn-save" onClick={printBilan} disabled={busyBilanPdf}>{busyBilanPdf ? "Génération…" : "Enregistrer en PDF"}</button>
              </div>
            </div>
            <div className="bilan-print">
              <h1>Bilan comptable mensuel — APESPOT WI-FI</h1>
              <div className="bilan-sub">
                Période : {bilanMonthLabel} · Généré le {new Date().toLocaleDateString("fr-FR", { day: "2-digit", month: "2-digit", year: "numeric" })}
              </div>

              <div className="bilan-cards">
                <div className="bilan-card"><div className="bn">{fmtFCFA(bilanData.total)}</div><div className="bl">Total encaissé</div></div>
                <div className="bilan-card"><div className="bn">{bilanData.count}</div><div className="bl">Paiements</div></div>
                <div className="bilan-card"><div className="bn">{fmtFCFA(bilanData.avg)}</div><div className="bl">Montant moyen</div></div>
                <div className="bilan-card"><div className="bn">{clients.length}</div><div className="bl">Clients au total</div></div>
              </div>

              <h3>Répartition par mode de paiement</h3>
              <table>
                <thead><tr><th>Mode</th><th style={{ textAlign: "right" }}>Nb</th><th style={{ textAlign: "right" }}>Montant</th><th style={{ textAlign: "right" }}>Part</th></tr></thead>
                <tbody>
                  {bilanData.byMode.length === 0 && (
                    <tr><td colSpan={4} className="bilan-empty">Aucun paiement enregistré pour ce mois.</td></tr>
                  )}
                  {bilanData.byMode.map((r) => (
                    <tr key={r.mode}>
                      <td>{r.mode}</td>
                      <td style={{ textAlign: "right" }}>{r.count}</td>
                      <td style={{ textAlign: "right" }}>{fmtFCFA(r.sum)}</td>
                      <td style={{ textAlign: "right" }}>{bilanData.total ? Math.round((r.sum / bilanData.total) * 100) : 0}%</td>
                    </tr>
                  ))}
                  {bilanData.byMode.length > 0 && (
                    <tr className="bilan-total-row">
                      <td>Total</td>
                      <td style={{ textAlign: "right" }}>{bilanData.count}</td>
                      <td style={{ textAlign: "right" }}>{fmtFCFA(bilanData.total)}</td>
                      <td style={{ textAlign: "right" }}>100%</td>
                    </tr>
                  )}
                </tbody>
              </table>

              <h3>Charges & bénéfice net</h3>
              <table>
                <tbody>
                  <tr>
                    <td>Total encaissé (abonnements)</td>
                    <td style={{ textAlign: "right" }}>{fmtFCFA(bilanData.total)}</td>
                  </tr>
                  <tr>
                    <td>Carburant technicien ({bilanData.fuelCount} déplacement{bilanData.fuelCount > 1 ? "s" : ""})</td>
                    <td style={{ textAlign: "right", color: "#B3261E" }}>− {fmtFCFA(bilanData.fuelTotal)}</td>
                  </tr>
                  <tr>
                    <td>Lignes ({bilanData.lignesCount} ligne{bilanData.lignesCount > 1 ? "s" : ""} active{bilanData.lignesCount > 1 ? "s" : ""})</td>
                    <td style={{ textAlign: "right", color: "#B3261E" }}>− {fmtFCFA(bilanData.lignesMonthTotal)}</td>
                  </tr>
                  <tr>
                    <td>Perdiem ({bilanData.perdiemCount} versement{bilanData.perdiemCount > 1 ? "s" : ""})</td>
                    <td style={{ textAlign: "right", color: "#B3261E" }}>− {fmtFCFA(bilanData.perdiemMonthTotal)}</td>
                  </tr>
                  <tr>
                    <td>Autres dépenses ({bilanData.autresCount})</td>
                    <td style={{ textAlign: "right", color: "#B3261E" }}>− {fmtFCFA(bilanData.autresMonthTotal)}</td>
                  </tr>
                  <tr className="bilan-total-row">
                    <td>Bénéfice net du mois</td>
                    <td style={{ textAlign: "right" }}>{fmtFCFA(bilanData.netBenefit)}</td>
                  </tr>
                </tbody>
              </table>

              <h3>Détail des paiements du mois</h3>
              <table>
                <thead><tr><th>Date</th><th>Client</th><th>Mode</th><th style={{ textAlign: "right" }}>Montant</th><th>Note</th></tr></thead>
                <tbody>
                  {bilanData.sorted.length === 0 && (
                    <tr><td colSpan={5} className="bilan-empty">Aucun paiement enregistré pour ce mois.</td></tr>
                  )}
                  {bilanData.sorted.map((p) => (
                    <tr key={p.id}>
                      <td>{fmtDate(p.date)}</td>
                      <td>{p.clientNom || "—"}</td>
                      <td>{p.mode || "—"}</td>
                      <td style={{ textAlign: "right" }}>{fmtFCFA(p.montant)}</td>
                      <td>{p.note || "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>

              <h3>État du parc clients WiFi (à la date de génération)</h3>
              <table>
                <thead><tr><th>Statut</th><th style={{ textAlign: "right" }}>Nombre</th></tr></thead>
                <tbody>
                  <tr><td>Expirés</td><td style={{ textAlign: "right" }}>{bilanData.nbExpire}</td></tr>
                  <tr><td>À surveiller</td><td style={{ textAlign: "right" }}>{bilanData.nbAttention}</td></tr>
                  <tr><td>À jour</td><td style={{ textAlign: "right" }}>{bilanData.nbOk}</td></tr>
                  <tr className="bilan-total-row"><td>Total clients</td><td style={{ textAlign: "right" }}>{clients.length}</td></tr>
                </tbody>
              </table>

              <div className="bilan-footer">APESPOT WI-FI · Gestion des clients · Document généré automatiquement</div>
            </div>
          </div>
        </div>
      )}

      {toast && <div className="toast show">{toast}</div>}
    </div>
  );
}

// -------------------- Styles (same design language as the HTML version) --------------------
const CSS = `
.wifi-app{
  --bg:#080C13; --bg-panel:#121A26; --bg-card:#151E2B; --bg-hover:#1D2836; --line:#26313F;
  --card-top:#1A2432; --card-bot:#131B27;                 /* dégradé subtil des cartes */
  --hair:rgba(255,255,255,.06);                            /* filet lumineux */
  --shadow:0 1px 0 rgba(255,255,255,.03) inset, 0 10px 30px -14px rgba(0,0,0,.7);
  --text:#EAF1F8; --text-dim:#93A3B5; --text-faint:#5E6C7D;
  --cyan:#3ED8C3; --cyan-dim:#12463F; --red:#F0555F; --red-dim:#3C1E24;
  --amber:#F5AC3C; --amber-dim:#402C12; --green:#3FD684; --green-dim:#123425;
  --mono:ui-monospace,SFMono-Regular,'JetBrains Mono',Menlo,Consolas,monospace;
  --sans:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Roboto,sans-serif;
  background:
    radial-gradient(1100px 560px at 8% -8%, rgba(62,216,195,.11), transparent 55%),
    radial-gradient(1000px 680px at 100% -4%, rgba(56,120,190,.10), transparent 52%),
    radial-gradient(900px 900px at 50% 120%, rgba(62,216,195,.05), transparent 60%),
    linear-gradient(180deg,#0B111B 0%, var(--bg) 60%);
  color:var(--text); font-family:var(--sans); min-height:100vh; padding:28px 20px 60px;
}
.wifi-app *{box-sizing:border-box;}
.wifi-app{-webkit-text-size-adjust:100%;text-size-adjust:100%;}
/* Barre supérieure FIGÉE : englobe le logo + les onglets, reste visible au défilement. */
/* NB : pas de backdrop-filter ici — sinon .topbar deviendrait le bloc conteneur
   des éléments position:fixed descendants (le fond du menu mobile), qui ne
   couvrirait plus tout l'écran. Un fond quasi opaque suffit. */
.wifi-app .topbar{position:sticky;top:0;z-index:50;margin:0 -20px 16px;padding:0 20px;background:#0A0E16;box-shadow:0 10px 22px -12px rgba(0,0,0,.75);}
.wifi-app header{display:flex;justify-content:space-between;align-items:flex-end;gap:20px;flex-wrap:wrap;margin:0 0 8px;padding:14px 0 4px;}
.wifi-app .topbar .tabs{margin-bottom:0;}
.wifi-app .topbar .tabs-mobile-wrap{margin-bottom:0;}
.wifi-app .brand{display:flex;align-items:center;gap:14px;}
.wifi-app .brand-mark{width:44px;height:44px;border-radius:12px;background:linear-gradient(145deg,var(--cyan),#1E9E8C);display:flex;align-items:center;justify-content:center;box-shadow:0 0 0 1px rgba(62,216,195,.25), 0 8px 20px -6px rgba(62,216,195,.5);}
.wifi-app .brand-mark svg{width:24px;height:24px;}
.wifi-app .brand-mark.brand-mark-logo{width:auto;height:62px;padding:0;background:transparent;box-shadow:none;border-radius:0;}
.wifi-app .brand-mark.brand-mark-logo img{height:100%;width:auto;display:block;}
.wifi-app .brand h1{font-size:20px;margin:0;letter-spacing:.2px;font-weight:700;color:#FFE9A8;}
.wifi-app .brand .sub{font-size:12.5px;color:var(--text-dim);margin-top:2px;letter-spacing:.3px;}
.wifi-app .today-box{display:flex;align-items:baseline;gap:10px;font-family:var(--mono);}
.wifi-app .today-box .label{font-size:12px;color:#FFD400;letter-spacing:1px;text-transform:uppercase;font-weight:700;order:-1;}
.wifi-app .today-box .val{font-size:16px;color:var(--cyan);font-weight:600;white-space:nowrap;}
@media (max-width:640px){ .wifi-app .today-box .label{display:none;} .wifi-app{padding-top:0;} .wifi-app header{margin-top:0;padding-top:8px;} }
.wifi-app .tabs{display:flex;gap:8px;margin-bottom:22px;border-bottom:1px solid var(--line);overflow-x:auto;-webkit-overflow-scrolling:touch;scrollbar-width:none;}
.wifi-app .tabs::-webkit-scrollbar{display:none;}
.wifi-app .tab{padding:10px 12px;margin-bottom:-1px;background:none;border:none;color:#D5DEE8;font-size:13.5px;font-weight:800;cursor:pointer;border-bottom:2px solid transparent;font-family:var(--sans);white-space:nowrap;flex-shrink:0;}
.wifi-app .tab.active{color:var(--cyan);border-bottom-color:var(--cyan);font-weight:800;text-shadow:0 0 16px rgba(62,216,195,.45);}
.wifi-app .tab:hover{color:#FFFFFF;}
.wifi-app .tab-badge{display:inline-flex;align-items:center;justify-content:center;min-width:16px;height:16px;padding:0 4px;margin-left:5px;border-radius:8px;background:var(--red);color:#fff;font-size:10px;font-weight:700;vertical-align:middle;}
/* Regroupement desktop : onglets « groupe » avec menu déroulant vertical */
.wifi-app .tabs-desktop{overflow:visible;} /* laisse le menu déroulant déborder la barre */
.wifi-app .tab-group-wrap{position:relative;display:inline-flex;align-items:stretch;flex-shrink:0;}
.wifi-app .group-backdrop{position:fixed;inset:0;z-index:60;}
.wifi-app .group-pop{position:absolute;top:calc(100% + 2px);left:0;z-index:71;min-width:172px;background:var(--bg-panel);border:1px solid var(--line);border-radius:12px;box-shadow:0 18px 40px -10px rgba(0,0,0,.85);display:flex;flex-direction:column;gap:3px;padding:7px;animation:apPopIn .16s ease;transform-origin:top left;}
.wifi-app .group-it{display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;padding:10px 12px;border:none;border-radius:8px;background:none;color:#D5DEE8;font-family:var(--sans);font-size:13.5px;font-weight:700;cursor:pointer;white-space:nowrap;text-align:left;}
.wifi-app .group-it:hover{background:var(--bg-hover);color:#fff;}
.wifi-app .group-it.act{color:var(--cyan);}
/* --- Menu Export (Excel / PDF) --- */
.wifi-app .export-menu-wrap{position:relative;display:inline-flex;}
.wifi-app .export-backdrop{position:fixed;inset:0;z-index:40;}
.wifi-app .export-menu{position:absolute;top:calc(100% + 6px);right:0;z-index:41;background:var(--bg-panel);border:1px solid var(--line);border-radius:10px;box-shadow:0 14px 34px -10px rgba(0,0,0,.8);padding:6px;display:flex;flex-direction:column;gap:4px;min-width:150px;animation:apPopIn .14s ease;}
.wifi-app .export-menu button{display:flex;align-items:center;gap:9px;width:100%;padding:11px 13px;border-radius:8px;background:var(--bg-card);border:1px solid transparent;color:var(--text);font-family:var(--sans);font-size:14px;font-weight:600;cursor:pointer;text-align:left;}
.wifi-app .export-menu button:hover{background:var(--cyan-dim);border-color:rgba(62,216,195,.35);}

/* --- Menu mobile : bouton + menu déroulant juste en dessous du bouton --- */
.wifi-app .tabs-mobile-wrap{display:none;position:relative;}
.wifi-app .drawer-backdrop{position:fixed;inset:0;z-index:69;background:rgba(0,0,0,.35);backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px);}
.wifi-app .drawer-pop{position:absolute;top:calc(100% - 10px);left:0;z-index:71;width:max-content;max-width:78vw;min-width:0;background:var(--bg-panel);border:1px solid var(--line);border-radius:12px;box-shadow:0 18px 40px -10px rgba(0,0,0,.85);display:flex;flex-direction:column;gap:4px;padding:8px;max-height:72vh;overflow-y:auto;animation:apPopIn .16s ease;transform-origin:top left;}
@keyframes apPopIn{from{opacity:0;transform:translateY(-6px);}to{opacity:1;transform:translateY(0);}}
.wifi-app .mb-chev{flex:none;color:var(--text-dim);font-size:12px;transition:transform .2s;}
.wifi-app .mb-chev.open{transform:rotate(180deg);}
.wifi-app .drawer-it{display:flex;align-items:center;gap:8px;padding:12px 13px;border-radius:9px;background:var(--bg-card);border:1px solid transparent;color:var(--text-dim);font-family:var(--sans);font-size:14.5px;font-weight:600;cursor:pointer;text-align:left;white-space:nowrap;}
.wifi-app .drawer-it .nm{flex:0 0 auto;}
.wifi-app .drawer-it.act{background:var(--cyan-dim);border-color:rgba(62,216,195,.4);color:var(--cyan);font-weight:800;}
@media (max-width:640px){
  .wifi-app .tabs-desktop{display:none;}
  .wifi-app .tabs-mobile-wrap{display:block;margin-bottom:18px;}
  .wifi-app .tabs-mobile-btn{display:flex;align-items:center;gap:11px;width:100%;padding:13px 15px;border-radius:12px;background:linear-gradient(145deg,#17222F,#121A26);border:1px solid var(--line);color:var(--text);font-family:var(--sans);font-size:15px;font-weight:700;cursor:pointer;}
  .wifi-app .tabs-mobile-btn .burger{font-size:18px;color:var(--cyan);flex:none;}
  .wifi-app .tabs-mobile-btn .nm{flex:1;text-align:left;}
}
.wifi-app .session-warning{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;background:var(--amber-dim);border:1px solid var(--amber);color:var(--amber);padding:10px 14px;border-radius:10px;font-size:12.5px;font-weight:600;margin-bottom:16px;}
.wifi-app .renew-confirm-box{background:var(--green-dim);border:1px solid var(--green);color:var(--green);padding:14px 16px;border-radius:10px;font-size:14px;font-weight:600;text-align:center;margin:16px 0;}
.wifi-app .session-warning button{flex-shrink:0;padding:6px 14px;font-size:11.5px;}
.wifi-app .stats{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-bottom:22px;}
.wifi-app .stat{background:linear-gradient(160deg,var(--card-top) 0%,var(--card-bot) 100%);border:1px solid var(--hair);border-radius:16px;padding:16px 18px;position:relative;overflow:hidden;box-shadow:var(--shadow);}
.wifi-app .stat::before{content:"";position:absolute;left:0;top:0;bottom:0;width:3px;border-radius:3px;}
.wifi-app .stat::after{content:"";position:absolute;right:-40px;top:-40px;width:120px;height:120px;border-radius:50%;opacity:.10;filter:blur(6px);pointer-events:none;}
.wifi-app .stat.expire::before{background:var(--red);box-shadow:0 0 14px 1px var(--red);}
.wifi-app .stat.attention::before{background:var(--amber);box-shadow:0 0 14px 1px var(--amber);}
.wifi-app .stat.ok::before{background:var(--green);box-shadow:0 0 14px 1px var(--green);}
.wifi-app .stat.total::before{background:var(--cyan);box-shadow:0 0 14px 1px var(--cyan);}
.wifi-app .stat.expire::after{background:var(--red);}
.wifi-app .stat.attention::after{background:var(--amber);}
.wifi-app .stat.ok::after{background:var(--green);}
.wifi-app .stat.total::after{background:var(--cyan);}
.wifi-app .stat .n{font-family:var(--mono);font-size:24px;font-weight:700;line-height:1;position:relative;}
.wifi-app .stat .l{font-size:12px;color:var(--text-dim);margin-top:6px;letter-spacing:.3px;}
.wifi-app .stats.stats-mini{grid-template-columns:repeat(2,1fr);gap:10px;margin-bottom:6px;}
.wifi-app .stats-mini .stat{padding:12px 14px;border-radius:12px;}
.wifi-app .stats-mini .stat .n{font-size:17px;}
.wifi-app .stats-mini .stat .l{font-size:11px;margin-top:4px;}
.wifi-app .toolbar{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:16px;}
.wifi-app .search{flex:1;min-width:180px;position:relative;}
.wifi-app .search input{width:100%;padding:10px 14px 10px 36px;border-radius:10px;background:var(--bg-card);border:1px solid var(--line);color:var(--text);font-size:13.5px;font-family:var(--sans);outline:none;}
.wifi-app .search input:focus{border-color:var(--cyan);}
.wifi-app .search svg{position:absolute;left:11px;top:50%;transform:translateY(-50%);width:15px;height:15px;color:var(--text-faint);}
.wifi-app .chips{display:flex;gap:6px;flex-wrap:wrap;}
.wifi-app .chip{padding:8px 13px;border-radius:9px;border:1px solid var(--line);background:var(--bg-card);color:var(--text-dim);font-size:12.5px;cursor:pointer;font-family:var(--sans);white-space:nowrap;transition:.15s;}
.wifi-app .chip:hover{border-color:var(--text-faint);color:var(--text);}
.wifi-app .chip.active{background:var(--cyan-dim);border-color:var(--cyan);color:var(--cyan);}
.wifi-app .btn-add{padding:8px 13px;border-radius:9px;border:none;background:var(--cyan);color:#08201C;font-weight:700;font-size:12.5px;cursor:pointer;display:flex;align-items:center;gap:6px;white-space:nowrap;flex-shrink:0;}
.wifi-app .btn-add:hover{filter:brightness(1.08);}
.wifi-app .btn-add svg{width:14px;height:14px;flex-shrink:0;}
.wifi-app .chart-card{background:linear-gradient(160deg,var(--card-top) 0%,var(--card-bot) 100%);border:1px solid var(--hair);border-radius:16px;padding:18px 20px;margin-bottom:16px;box-shadow:var(--shadow);}
.wifi-app .chart-card .ctitle{font-size:12px;color:var(--text-dim);letter-spacing:.3px;margin-bottom:16px;}
.wifi-app .caisse-calc{font-family:var(--mono);font-size:13.5px;}
.wifi-app .caisse-calc-row{display:flex;justify-content:space-between;align-items:center;padding:9px 0;border-bottom:1px solid var(--line);color:var(--text-dim);}
.wifi-app .caisse-calc-row b{color:var(--text);font-weight:700;}
.wifi-app .caisse-calc-row.neg b{color:var(--red);}
.wifi-app .caisse-calc-row.total{border-bottom:none;border-top:2px solid var(--text-faint);margin-top:4px;padding-top:12px;font-size:15px;}
.wifi-app .caisse-calc-row.total span{color:var(--text);font-weight:700;}
.wifi-app .caisse-calc-row.total b{color:var(--green);}
.wifi-app .versement-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:11px 0;border-bottom:1px solid var(--line);}
.wifi-app .versement-row:last-child{border-bottom:none;}
.wifi-app .versement-main{font-size:13.5px;color:var(--text);}
.wifi-app .versement-sub{font-size:11.5px;color:var(--text-faint);margin-top:3px;}
.wifi-app .chart-bars{display:flex;align-items:flex-end;gap:14px;height:120px;}
.wifi-app .chart-col{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:flex-end;height:100%;gap:8px;}
.wifi-app .chart-col .bar{width:100%;max-width:38px;border-radius:5px 5px 2px 2px;background:linear-gradient(180deg,var(--cyan),var(--cyan-dim));min-height:3px;transition:height .3s;}
.wifi-app .chart-col .clabel{font-size:10.5px;color:var(--text-faint);font-family:var(--mono);text-transform:uppercase;}
.wifi-app .chart-col .cval{font-size:10px;color:var(--text-dim);font-family:var(--mono);}
.wifi-app .loyalty-row{display:flex;gap:28px;flex-wrap:wrap;}
.wifi-app .loyalty-item{min-width:120px;}
.wifi-app .loyalty-val{font-family:var(--mono);font-size:24px;font-weight:700;color:var(--cyan);}
.wifi-app .loyalty-val.loyalty-green{color:var(--green);}
.wifi-app .loyalty-label{font-size:11px;color:var(--text-dim);margin-top:4px;}
.wifi-app .row-actions-history{margin-bottom:16px;}
.wifi-app .rah-title{font-size:10.5px;text-transform:uppercase;letter-spacing:.5px;color:var(--text-faint);margin-bottom:8px;}
.wifi-app .rah-item{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:7px 0;border-bottom:1px solid var(--line);font-size:12px;}
.wifi-app .rah-item:last-child{border-bottom:none;}
.wifi-app .verse-band{background:rgba(245,224,120,.16);border:1px solid rgba(245,224,120,.45);border-radius:8px;padding:8px 12px;margin:9px 0;font-size:11px;font-weight:700;color:#e6cf6e;text-align:center;letter-spacing:.2px;}
.wifi-app .rah-date{color:var(--text-dim);font-family:var(--mono);font-size:11px;flex-shrink:0;}
.wifi-app .rah-amount{color:var(--green);font-weight:700;font-family:var(--mono);flex-shrink:0;}
.wifi-app .rah-empty{font-size:12px;color:var(--text-faint);}
.wifi-app .table-shell{background:linear-gradient(160deg,var(--card-top) 0%,var(--card-bot) 100%);border:1px solid var(--hair);border-radius:16px;overflow-x:auto;-webkit-overflow-scrolling:touch;box-shadow:var(--shadow);}
.wifi-app .scroll-list{max-height:320px;overflow-y:auto;-webkit-overflow-scrolling:touch;overscroll-behavior:contain;border:1px solid var(--line);border-radius:12px;padding:0 10px;}
.wifi-app .table-shell.table-scroll{max-height:65vh;overflow-y:auto;overscroll-behavior:contain;}
.wifi-app .table-shell.table-scroll thead th{position:sticky;top:0;background:var(--bg-panel);z-index:2;}
/* Colonne Client épinglée à gauche : reste visible quand on défile vers la
   droite pour atteindre les boutons de gestion. */
.wifi-app .table-scroll table td:first-child,
.wifi-app .table-scroll table th:first-child{position:sticky;left:0;background:var(--bg-panel);z-index:1;box-shadow:2px 0 6px rgba(0,0,0,.28);}
.wifi-app .table-scroll thead th:first-child{z-index:3;}
.wifi-app .table-scroll tbody tr:hover td:first-child{background:var(--bg-hover);}
.wifi-app table{width:100%;min-width:720px;border-collapse:collapse;}
.wifi-app thead th{text-align:left;font-size:11px;text-transform:uppercase;letter-spacing:.8px;color:var(--text-faint);padding:13px 16px;font-weight:600;border-bottom:1px solid var(--line);cursor:pointer;user-select:none;}
.wifi-app thead th:hover{color:var(--text-dim);}
.wifi-app tbody td{padding:13px 16px;font-size:13.5px;border-bottom:1px solid var(--line);vertical-align:middle;}
.wifi-app tbody tr:last-child td{border-bottom:none;}
.wifi-app tbody tr:hover{background:var(--bg-hover);}
.wifi-app tbody tr.row-clickable{cursor:pointer;}
.wifi-app .client-name{font-weight:600;color:var(--text);}
.wifi-app .offre,.wifi-app .exp-date{font-family:var(--mono);font-size:12.5px;color:var(--text-dim);}
.wifi-app .jours{font-family:var(--mono);font-weight:700;}
.wifi-app .jours.neg{color:var(--red);}
.wifi-app .jours.mid{color:var(--amber);}
.wifi-app .jours.pos{color:var(--green);}
.wifi-app .jours.na{color:var(--text-faint);font-weight:400;}
.wifi-app .signal{display:inline-flex;align-items:flex-end;gap:2px;height:16px;}
.wifi-app .signal i{display:block;width:3px;border-radius:1px;background:var(--line);}
.wifi-app .signal i:nth-child(1){height:5px;}
.wifi-app .signal i:nth-child(2){height:8px;}
.wifi-app .signal i:nth-child(3){height:11px;}
.wifi-app .signal i:nth-child(4){height:14px;}
.wifi-app .signal.red i:nth-child(1){background:var(--red);}
.wifi-app .signal.amber i:nth-child(1),.wifi-app .signal.amber i:nth-child(2){background:var(--amber);}
.wifi-app .signal.green i{background:var(--green);}
.wifi-app .signal.na i{background:var(--line);}
.wifi-app .badge{display:inline-flex;align-items:center;gap:6px;padding:5px 10px;border-radius:7px;font-size:11.5px;font-weight:700;letter-spacing:.3px;white-space:nowrap;}
.wifi-app .badge.EXPIRE{background:var(--red-dim);color:var(--red);}
.wifi-app .badge.ATTENTION{background:var(--amber-dim);color:var(--amber);}
.wifi-app .badge.OK{background:var(--green-dim);color:var(--green);}
.wifi-app .badge.NA{background:#222E3D;color:var(--text-faint);}
.wifi-app .action-text{font-size:12.5px;color:var(--text-dim);}
.wifi-app .action-text.urgent{color:var(--red);font-weight:600;}
.wifi-app .action-text.warn{color:var(--amber);font-weight:600;}
.wifi-app .row-actions{display:flex;gap:6px;justify-content:flex-end;}
.wifi-app .icon-btn{width:28px;height:28px;border-radius:7px;border:1px solid var(--line);background:transparent;color:var(--text-faint);cursor:pointer;display:flex;align-items:center;justify-content:center;}
.wifi-app .icon-btn.locked, .wifi-app .row-action-btn.locked{opacity:.4;}
.wifi-app .copy-chip{display:inline-flex;align-items:center;gap:6px;margin-top:8px;padding:6px 12px;border-radius:8px;border:1px solid var(--line);background:#2A3747;color:var(--text-dim);font-size:12px;font-family:var(--mono);cursor:pointer;}
.wifi-app .copy-chip:hover{background:#33455A;color:var(--text);}
.wifi-app .copy-chip:active{background:var(--cyan-dim);color:var(--cyan);}
.wifi-app .icon-btn:hover{border-color:var(--cyan);color:var(--cyan);}
.wifi-app .icon-btn.del:hover{border-color:var(--red);color:var(--red);}
.wifi-app .icon-btn.wa:hover{border-color:#25D366;color:#25D366;}
.wifi-app .row-actions-modal{max-width:340px;}
.wifi-app .row-actions-sub{font-size:12.5px;color:var(--text-dim);margin-top:-10px;margin-bottom:16px;}
.wifi-app .row-actions-list{display:flex;flex-direction:column;gap:8px;}
.wifi-app .row-action-btn{display:flex;align-items:center;gap:10px;width:100%;padding:12px 14px;border-radius:10px;border:1px solid var(--line);background:var(--bg-card);color:var(--text);font-size:13.5px;font-weight:600;cursor:pointer;font-family:var(--sans);text-align:left;}
.wifi-app .bonus-unit-row{display:flex;gap:8px;}
.wifi-app .bonus-unit-row .row-action-btn{justify-content:center;text-align:center;}
.wifi-app .bonus-amount-row{display:flex;gap:8px;align-items:center;}
.wifi-app .bonus-amount-row input{flex:1;min-width:0;padding:11px 12px;border-radius:9px;border:2px solid #6B7C99;background:#2C3B52;color:#FFFFFF;font-size:13.5px;outline:none;}
.wifi-app .row-action-btn svg{width:16px;height:16px;flex-shrink:0;}
.wifi-app .row-action-btn:hover{border-color:var(--text-faint);}
.wifi-app .row-action-btn.wa{color:#25D366;}
.wifi-app .row-action-btn.wa:hover{border-color:#25D366;background:rgba(37,211,102,.08);}
.wifi-app .row-action-btn.del{color:var(--red);}
.wifi-app .row-action-btn.del:hover{border-color:var(--red);background:var(--red-dim);}
.wifi-app .icon-btn svg{width:14px;height:14px;}
.wifi-app .empty{padding:50px 20px;text-align:center;color:var(--text-faint);font-size:13.5px;}
.wifi-app .client-list-shell{overflow-x:visible;}
.wifi-app .client-list-header{display:flex;justify-content:space-between;align-items:center;padding:10px 14px;border-bottom:1px solid var(--line);font-size:10.5px;text-transform:uppercase;letter-spacing:.6px;color:var(--text-faint);}
.wifi-app .client-list-header span{cursor:pointer;user-select:none;}
.wifi-app .client-list-header span:hover{color:var(--text-dim);}
.wifi-app .client-row{padding:10px 14px;border-bottom:1px solid var(--line);cursor:pointer;display:flex;flex-direction:column;gap:4px;}
.wifi-app .client-row:last-child{border-bottom:none;}
.wifi-app .client-row:hover{background:var(--bg-hover);}
.wifi-app .client-row-top{display:flex;align-items:center;justify-content:space-between;gap:8px;}
.wifi-app .client-row-left{display:flex;align-items:center;gap:8px;min-width:0;}
.wifi-app .client-row-server{flex:1;text-align:center;font-size:12px;color:var(--text-dim);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding:0 8px;}
.wifi-app .has-server-col .client-list-header{display:grid;grid-template-columns:1.3fr 1fr 1fr 1fr;gap:8px;align-items:center;position:sticky;top:0;z-index:2;background:var(--card-top);}
.wifi-app .has-server-col .client-list-header span:nth-child(1){justify-self:start;}
.wifi-app .has-server-col .client-list-header span:nth-child(2),
.wifi-app .has-server-col .client-list-header span:nth-child(3){justify-self:center;text-align:center;}
.wifi-app .has-server-col .client-list-header .col-server{justify-self:center;text-align:center;cursor:default;}
.wifi-app .has-server-col .client-row-top{display:grid;grid-template-columns:1.3fr 1fr 1fr 1fr;gap:8px;align-items:center;}
.wifi-app .has-server-col .client-row-left{justify-self:start;min-width:0;}
.wifi-app .has-server-col .client-row-offre{justify-self:center;text-align:center;font-size:12px;color:var(--text-dim);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%;padding:0 4px;}
.wifi-app .has-server-col .client-row-top>.badge{justify-self:center;}
.wifi-app .has-server-col .client-row-server{flex:none;justify-self:center;text-align:center;padding:0 4px;}
.wifi-app .client-row-name{font-weight:600;font-size:13.5px;color:var(--text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.wifi-app .client-row-meta{display:flex;align-items:center;gap:6px;font-size:11.5px;font-family:var(--mono);color:var(--text-dim);flex-wrap:wrap;padding-left:22px;}
.wifi-app .client-row-meta .dot{color:var(--text-faint);}
.wifi-app .tech-call-btn{width:100%;box-sizing:border-box;margin-top:14px;margin-bottom:12px;display:flex;align-items:center;justify-content:center;gap:8px;padding:12px 14px;border-radius:10px;background:rgba(34,197,94,.14);border:1px solid rgba(34,197,94,.45);color:#4ade80;text-decoration:none;font-family:var(--sans);font-weight:700;font-size:15px;transition:background .15s;}
.wifi-app .tech-call-btn:active{background:rgba(34,197,94,.28);}
.wifi-app .tech-call-btn .tech-call-ico{font-size:17px;}
.wifi-app .tech-call-btn .tech-call-num{font-family:var(--mono);font-weight:600;color:#bbf7d0;letter-spacing:.3px;}
.wifi-app .tech-call-none{margin-top:14px;margin-bottom:12px;text-align:center;font-size:12.5px;font-style:italic;color:var(--text-faint);}
.wifi-app .client-row-meta .jours{font-size:11.5px;}
.wifi-app .client-row-meta .action-text{font-size:11.5px;font-family:var(--sans);}
.wifi-app .client-list-scroll{max-height:344px;overflow-y:auto;scrollbar-width:thin;scrollbar-color:var(--line) transparent;}
.wifi-app .client-list-scroll::-webkit-scrollbar{width:8px;}
.wifi-app .client-list-scroll::-webkit-scrollbar-track{background:transparent;}
.wifi-app .client-list-scroll::-webkit-scrollbar-thumb{background:var(--line);border-radius:8px;}
.wifi-app .client-list-scroll::-webkit-scrollbar-thumb:hover{background:var(--text-faint);}
.wifi-app .overlay{position:fixed;inset:0;background:rgba(6,10,15,.7);backdrop-filter:blur(3px);display:flex;align-items:center;justify-content:center;z-index:50;padding:20px;}
.wifi-app .modal{background:var(--bg-panel);border:1px solid var(--line);border-radius:16px;width:100%;max-width:420px;padding:24px;max-height:90vh;overflow-y:auto;}
.wifi-app .modal.modal-wide{max-width:780px;}
.wifi-app .client-form-grid{display:grid;grid-template-columns:1fr 1fr;gap:0 22px;align-items:start;}
@media (max-width:680px){
  .wifi-app .modal.modal-wide{max-width:430px;}
  .wifi-app .client-form-grid{grid-template-columns:1fr;}
}
.wifi-app .modal h2{margin:0 0 18px;font-size:16px;}
.wifi-app .field{margin-bottom:14px;}
.wifi-app .field label{font-size:12px;color:var(--text-dim);display:block;margin-bottom:6px;letter-spacing:.2px;}
.wifi-app .field input,.wifi-app .field select,.wifi-app .field textarea{width:100%;padding:11px 12px;border-radius:9px;border:2px solid #6B7C99;background:#2C3B52;color:#FFFFFF;font-size:13.5px;font-family:var(--sans);outline:none;box-shadow:inset 0 1px 3px rgba(0,0,0,.3);}
.wifi-app .field textarea{resize:vertical;min-height:60px;}
.wifi-app .field input:focus,.wifi-app .field select:focus,.wifi-app .field textarea:focus{border-color:var(--cyan);box-shadow:0 0 0 4px var(--cyan-dim);}
.wifi-app .field input::placeholder,.wifi-app .field textarea::placeholder{color:#B7C2D4;}
.wifi-app .field select{background-image:linear-gradient(45deg, transparent 50%, #B7C2D4 50%),linear-gradient(135deg, #B7C2D4 50%, transparent 50%);background-position:calc(100% - 18px) center,calc(100% - 13px) center;background-size:5px 5px,5px 5px;background-repeat:no-repeat;appearance:none;-webkit-appearance:none;padding-right:36px;}
.wifi-app .modal-actions{display:flex;gap:10px;margin-top:20px;}
.wifi-app .modal-actions button{flex:1;padding:11px;border-radius:9px;border:1px solid var(--line);font-size:13px;font-weight:600;cursor:pointer;font-family:var(--sans);}
.wifi-app .btn-cancel{background:transparent;color:var(--text-dim);}
.wifi-app .btn-save{background:var(--cyan);color:#08201C;border-color:var(--cyan);}
.wifi-app button:disabled{opacity:.4;cursor:not-allowed;}
.wifi-app .toast{position:fixed;bottom:22px;left:50%;transform:translateX(-50%);background:var(--bg-card);border:1px solid var(--line);color:var(--text);padding:11px 18px;border-radius:10px;font-size:13px;z-index:60;}
.wifi-app footer{text-align:center;color:var(--text-faint);font-size:11.5px;margin-top:28px;letter-spacing:.2px;}
.wifi-app .btn-add.btn-report{background:transparent;border:1px solid var(--cyan);color:var(--cyan);}
.wifi-app .btn-add.btn-report:hover{background:var(--cyan-dim);}
.wifi-app .bilan-modal{max-width:820px;padding:0;overflow:hidden;}
.wifi-app .bilan-toolbar{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;padding:18px 24px;border-bottom:1px solid var(--line);}
.wifi-app .bilan-toolbar-actions{display:flex;gap:10px;align-items:center;flex-wrap:wrap;}
.wifi-app .bilan-toolbar-actions input[type="month"]{padding:9px 12px;border-radius:9px;border:1px solid var(--line);background:var(--bg-card);color:var(--text);font-size:13px;font-family:var(--sans);}
.wifi-app .bilan-toolbar-actions button{padding:9px 14px;border-radius:9px;font-size:12.5px;font-weight:600;border:1px solid var(--line);cursor:pointer;font-family:var(--sans);}
.wifi-app .bilan-toolbar-actions .btn-save{background:var(--cyan);color:#08201C;border-color:var(--cyan);}
.wifi-app .bilan-toolbar-actions .btn-cancel{background:transparent;color:var(--text-dim);}
.wifi-app .bilan-print{background:#fff;color:#1A1A1A;padding:32px 36px;max-height:70vh;overflow-y:auto;font-family:var(--sans);}
.wifi-app .bilan-print h1{font-size:19px;margin:0 0 2px;color:#0E1520;}
.wifi-app .bilan-print .bilan-sub{font-size:12.5px;color:#5C6C7E;margin-bottom:22px;}
.wifi-app .bilan-print h3{font-size:12.5px;text-transform:uppercase;letter-spacing:.6px;color:#5C6C7E;margin:22px 0 10px;border-bottom:1px solid #E2E6EB;padding-bottom:6px;}
.wifi-app .bilan-print .bilan-cards{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-bottom:6px;}
.wifi-app .bilan-print .bilan-card{border:1px solid #E2E6EB;border-radius:10px;padding:12px 14px;}
.wifi-app .bilan-print .bilan-card .bn{font-family:var(--mono);font-size:18px;font-weight:700;color:#0E1520;}
.wifi-app .bilan-print .bilan-card .bl{font-size:10.5px;color:#8FA0B3;margin-top:4px;}
.wifi-app .bilan-print table{width:100%;border-collapse:collapse;font-size:12px;}
.wifi-app .bilan-print thead th{text-align:left;padding:7px 8px;background:#F4F6F8;color:#5C6C7E;font-size:10px;text-transform:uppercase;letter-spacing:.4px;border-bottom:1px solid #E2E6EB;}
.wifi-app .bilan-print tbody td{padding:7px 8px;border-bottom:1px solid #EFF2F5;}
.wifi-app .bilan-print tbody tr:last-child td{border-bottom:none;}
.wifi-app .bilan-print .bilan-total-row td{font-weight:700;border-top:2px solid #1A1A1A;background:#F4F6F8;}
.wifi-app .bilan-print .bilan-empty{color:#8FA0B3;font-size:12.5px;padding:10px 0;}
.wifi-app .bilan-print .bilan-footer{margin-top:26px;font-size:10.5px;color:#8FA0B3;text-align:center;}
@media print{
  body *{visibility:hidden;}
  .wifi-app .bilan-print, .wifi-app .bilan-print *{visibility:visible;}
  .wifi-app .bilan-print{position:absolute;left:0;top:0;width:100%;max-height:none;overflow:visible;padding:0;}
  .wifi-app .no-print{display:none !important;}
  @page{margin:16mm;}
}
.wifi-app .reminder-btn-mobile{display:none;}
.wifi-app .reminder-btn-desktop{display:inline-flex;}
.wifi-app .tabs-mobile-select{display:none;}
@media(max-width:640px){
  .wifi-app .stats{grid-template-columns:repeat(2,1fr);}
  .wifi-app .reminder-btn-mobile{display:inline-flex;align-items:center;justify-content:center;margin-left:auto;padding:6px 10px;font-size:16px;}
  .wifi-app .reminder-btn-desktop{display:none;}
  .wifi-app .tabs{overflow-x:auto;}
}

/* LOGIN SCREEN */
.wifi-app.login-screen{display:flex;align-items:center;justify-content:center;min-height:100vh;padding:20px;}
.wifi-app .login-card{width:100%;max-width:360px;background:var(--bg-panel);border:1px solid var(--line);border-radius:18px;padding:32px 26px;}
.wifi-app .app-version-badge{display:inline-block;padding:3px 10px;border-radius:20px;background:var(--cyan-dim);color:var(--cyan);font-size:11px;font-weight:700;letter-spacing:.3px;}
.wifi-app .login-roles{display:flex;flex-direction:column;gap:20px;}
.wifi-app .login-role-btn{width:100%;padding:16px;border-radius:12px;border:1px solid var(--line);background:var(--bg-card);cursor:pointer;text-align:center;font-family:var(--sans);}
.wifi-app .login-role-btn.role-admin{background:#9FEAC1;border-color:#9FEAC1;}
.wifi-app .login-role-btn.role-technicien{background:#FAD59D;border-color:#FAD59D;}
.wifi-app .login-role-btn.role-client{background:#9BDEFB;border-color:#9BDEFB;}
.wifi-app .login-role-btn.role-admin:hover,.wifi-app .login-role-btn.role-technicien:hover,.wifi-app .login-role-btn.role-client:hover{filter:brightness(1.08);}
.wifi-app .login-role-btn:not(.role-admin):not(.role-technicien):not(.role-client):hover{border-color:var(--cyan);background:var(--cyan-dim);}
.wifi-app .login-role-btn.role-admin .lr-title,.wifi-app .login-role-btn.role-admin .lr-sub,
.wifi-app .login-role-btn.role-technicien .lr-title,.wifi-app .login-role-btn.role-technicien .lr-sub,
.wifi-app .login-role-btn.role-client .lr-title,.wifi-app .login-role-btn.role-client .lr-sub{color:#0E1520;}
.wifi-app .login-role-btn .lr-title{font-size:19px;font-weight:700;color:var(--text);}
.wifi-app .login-role-btn .lr-sub{font-size:14px;color:var(--text-dim);margin-top:4px;}
.wifi-app .login-form label{font-size:12px;color:var(--text-dim);display:block;margin-bottom:8px;}
.wifi-app .login-form input{width:100%;padding:12px;border-radius:10px;border:1px solid var(--line);background:var(--bg-card);color:var(--text);}
.wifi-app .login-error{color:var(--red);font-size:12px;margin-top:10px;text-align:center;}

/* LOGOUT LINK */
.wifi-app .logout-link{background:none;border:none;color:var(--text-faint);font-size:11px;cursor:pointer;margin-top:6px;text-decoration:underline;font-family:var(--sans);}
.wifi-app .logout-link:hover{color:var(--text-dim);}
.wifi-app .logout-link.logout-inline{margin-top:0;font-size:10.5px;vertical-align:middle;}

/* COMPLAINT CARDS (technicien inbox) */
.wifi-app .complaint-card{background:var(--bg-card);border:1px solid var(--line);border-radius:12px;padding:14px 16px;margin-bottom:10px;}
.wifi-app .complaint-top{display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:6px;}
.wifi-app .complaint-client{font-weight:700;font-size:14px;}
.wifi-app .complaint-reason{font-size:13px;color:var(--cyan);font-weight:600;}
.wifi-app .complaint-meta{font-size:11.5px;color:var(--text-dim);margin-top:4px;font-family:var(--mono);}
.wifi-app .complaint-desc{font-size:12.5px;color:var(--text-dim);margin-top:8px;line-height:1.4;}
.wifi-app .complaint-reply-box{display:flex;gap:8px;margin-top:12px;}
.wifi-app .tech-comment-box{margin-top:12px;padding:10px 12px;border-radius:9px;background:var(--bg-panel);border:1px solid var(--line);}
.wifi-app .tech-comment-box label{display:block;font-size:11px;color:var(--text-dim);margin-bottom:6px;}
.wifi-app .tech-comment-box textarea{width:100%;padding:8px 10px;border-radius:8px;border:1.5px solid #445269;background:#222E40;color:#FFFFFF;font-size:12.5px;font-family:var(--sans);resize:vertical;margin-bottom:8px;}
.wifi-app .tech-comment-saved{font-size:12px;color:var(--text-dim);line-height:1.5;white-space:pre-line;margin-bottom:10px;padding-bottom:10px;border-bottom:1px solid var(--line);}
.wifi-app .tech-comment-saved-label{color:var(--cyan);font-weight:600;}
.wifi-app .tech-comment-readonly div{font-size:12.5px;color:var(--text);line-height:1.4;white-space:pre-line;}
.wifi-app .complaint-reply-box input{flex:1;min-width:0;}
.wifi-app .complaint-date{font-size:10.5px;color:var(--text-faint);margin-top:8px;}
.wifi-app .gps-captured{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:11px 14px;border-radius:10px;border:1px solid var(--green);background:var(--green-dim);flex-wrap:wrap;}
.wifi-app .gps-captured-info{display:flex;align-items:center;gap:8px;font-size:12.5px;color:var(--green);font-weight:600;}
.wifi-app .gps-dot{font-size:9px;}
.wifi-app .gps-view-link{color:var(--cyan);font-size:11.5px;text-decoration:underline;font-weight:600;margin-left:4px;}
.wifi-app .complaint-map-link{display:inline-block;margin-top:8px;font-size:12px;}
.wifi-app .fuel-estimate{display:flex;align-items:center;justify-content:center;gap:10px;flex-wrap:wrap;margin-top:8px;padding:8px 10px;border-radius:9px;background:var(--amber-dim);color:var(--amber);font-size:12px;font-weight:600;text-align:center;}
.wifi-app .fuel-locked{background:var(--red-dim);color:var(--red);font-weight:600;}
.wifi-app .approval-row{display:flex;align-items:center;justify-content:center;gap:8px;flex-wrap:wrap;margin:8px 0;text-align:center;}
.wifi-app .approval-badge{font-size:11.5px;font-weight:700;padding:5px 10px;border-radius:7px;}
.wifi-app .approval-badge.ok{background:var(--green-dim);color:var(--green);}
.wifi-app .approval-badge.pending{background:var(--amber-dim);color:var(--amber);}
.wifi-app .approval-badge.refused{background:var(--red-dim);color:var(--red);}
.wifi-app .fuel-logged{font-size:11px;color:var(--green);font-weight:700;}
.wifi-app .request-row{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:10px 0;border-top:1px solid var(--line);flex-wrap:wrap;}
.wifi-app .request-row:first-of-type{border-top:none;}
.wifi-app .request-client{font-weight:700;font-size:13.5px;}
.wifi-app .request-meta{font-size:11.5px;color:var(--text-dim);margin-top:2px;font-family:var(--mono);}
.wifi-app .request-date{font-size:10.5px;color:var(--text-faint);margin-top:2px;}
.wifi-app .request-actions{display:flex;gap:8px;}
.wifi-app .button-row{display:flex;gap:10px;margin-bottom:16px;}
.wifi-app .call-reminder{background:var(--green-dim);border:1px solid var(--green);color:var(--green);padding:11px 14px;border-radius:10px;font-size:12.5px;margin-bottom:14px;line-height:1.4;}
.wifi-app .ticket-duration-row{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 0;border-bottom:1px solid var(--line);}
.wifi-app .ticket-duration-row:last-of-type{border-bottom:none;}
.wifi-app .ticket-duration-label{font-family:var(--mono);font-weight:700;font-size:13.5px;color:var(--text);flex-shrink:0;}
.wifi-app .ticket-duration-row input{width:64px;padding:8px 6px;border-radius:8px;border:1px solid var(--line);background:var(--bg-card);color:var(--text);text-align:center;font-family:var(--sans);flex-shrink:0;}
.wifi-app .ticket-request-row{padding:8px 0;border-bottom:1px solid var(--line);}
.wifi-app .ticket-request-row:last-child{border-bottom:none;}
.wifi-app .status-select{padding:5px 10px;border-radius:7px;border:1px solid var(--line);background:var(--bg-panel);color:var(--text);font-size:11.5px;font-weight:700;}
.wifi-app .status-select:disabled{opacity:.75;cursor:not-allowed;}
.wifi-app .field select option,.wifi-app .status-select option,.wifi-app .tabs-mobile-select option{background:#2C3B52;color:#FFFFFF;}
.wifi-app .status-select.status-nouveau{color:var(--red);}
.wifi-app .status-select.status-en_cours{color:var(--amber);}
.wifi-app .status-select.status-resolu{color:var(--green);}

/* MESSAGE THREADS */
.wifi-app .thread-row{padding:12px 14px;border-bottom:1px solid var(--line);cursor:pointer;}
.wifi-app .thread-row:hover{background:var(--bg-hover);}
.wifi-app .thread-name{font-weight:700;font-size:13.5px;}
.wifi-app .thread-preview{font-size:12px;color:var(--text-dim);margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.wifi-app .thread-view{display:flex;flex-direction:column;height:60vh;}
.wifi-app .thread-messages{flex:1;overflow-y:auto;display:flex;flex-direction:column;gap:8px;padding:4px 2px;}
.wifi-app .msg-bubble{max-width:80%;padding:10px 13px;border-radius:12px;font-size:13px;line-height:1.4;}
.wifi-app .msg-bubble.msg-in{align-self:flex-start;background:var(--bg-card);border:1px solid var(--line);}
.wifi-app .msg-bubble.msg-out{align-self:flex-end;background:var(--cyan-dim);border:1px solid var(--cyan);color:var(--text);}
.wifi-app .thread-input{display:flex;gap:8px;margin-top:12px;}
.wifi-app .thread-input input{flex:1;padding:11px 14px;border-radius:10px;border:1px solid var(--line);background:var(--bg-card);color:var(--text);font-family:var(--sans);}
.wifi-app .thread-input button{flex-shrink:0;}
`;
