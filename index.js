console.log("Starting bot...");
const express = require("express");
const fs = require("fs");
const path = require("path");
const twilio = require("twilio");
const { understandMessage } = require("./gemini");

const MessagingResponse = twilio.twiml.MessagingResponse;

function sendTwiml(res, bodyText) {
  const twiml = `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${bodyText}</Message></Response>`;
  res.type("text/xml");
  res.status(200);
  res.send(twiml);
  console.log("[webhook] TwiML sent, length:", bodyText ? bodyText.length : 0);
}

/** Several <Message> nodes = several WhatsApp bubbles; avoids one huge body. */
function sendTwimlMessages(res, bodies) {
  const twiml = new MessagingResponse();
  for (const text of bodies) {
    if (text) twiml.message(text);
  }
  res.type("text/xml; charset=utf-8");
  res.status(200);
  res.send(twiml.toString());
  const total = bodies.reduce((n, b) => n + (b ? b.length : 0), 0);
  console.log("[webhook] TwiML sent,", bodies.length, "message(s), total chars:", total);
}

process.env.TWILIO_ACCOUNT_SID = "AC589489c5ca7e0694b0f1c68bbf93a670";
process.env.TWILIO_AUTH_TOKEN = "4283cfe61a631cd4c59c4179df3a61bf";
process.env.PORT = "3000";

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

const DB_PATH = path.join(__dirname, "donors.json");
const DB_ABS = path.resolve(DB_PATH);
/** Donors per WhatsApp bubble; all matches are still sent using multiple messages. */
const DONORS_PER_MESSAGE = 8;

/**
 * @param {"request"|"emergency"} mode
 * @returns {string[]} one string per outbound WhatsApp message
 */
function splitMatchesIntoMessages(matches, blood_group, location, mode) {
  const n = matches.length;
  const line = (d) =>
    mode === "emergency"
      ? `🆘 ${d.name} — ${d.blood_group} — ${d.location}\n📞 ${d.phone}`
      : `👤 ${d.name} — ${d.blood_group} — ${d.location}\n📞 ${d.phone}`;

  const messages = [];
  for (let i = 0; i < n; i += DONORS_PER_MESSAGE) {
    const slice = matches.slice(i, i + DONORS_PER_MESSAGE);
    const block = slice.map(line).join("\n\n");
    const partNum = Math.floor(i / DONORS_PER_MESSAGE) + 1;
    const totalParts = Math.ceil(n / DONORS_PER_MESSAGE);
    let head;
    if (i === 0) {
      head =
        mode === "emergency"
          ? `🚨 *EMERGENCY! ${blood_group} blood needed in ${location}*\n\n*${n} matching donor(s):*`
          : `✅ *Found ${n} donor(s) for ${blood_group} in ${location}:*`;
    } else {
      head = `*(${partNum}/${totalParts}) Donors ${i + 1}–${Math.min(i + DONORS_PER_MESSAGE, n)} of ${n}:*`;
    }
    messages.push(`${head}\n\n${block}`);
  }
  const foot =
    mode === "emergency"
      ? "Please respond immediately! 🙏"
      : "Please contact them directly. 🙏";
  messages[messages.length - 1] += `\n\n${foot}`;
  return messages;
}

function getDonors() {
  const data = JSON.parse(fs.readFileSync(DB_PATH, "utf8"));
  return Array.isArray(data.donors) ? data.donors : [];
}

function saveDonor(donor) {
  const raw = fs.readFileSync(DB_PATH, "utf8");
  const data = JSON.parse(raw);
  if (!Array.isArray(data.donors)) data.donors = [];
  data.donors.push(donor);
  fs.writeFileSync(DB_PATH, JSON.stringify(data, null, 2), "utf8");
  console.log(`[donors] saved "${donor.name}" → ${DB_ABS} (${data.donors.length} total)`);
}

function findDonors(blood_group, location) {
  const donors = getDonors();
  return donors.filter(
    (d) =>
      d.blood_group.toUpperCase() === blood_group.toUpperCase() &&
      d.location.toLowerCase().includes(location.toLowerCase())
  );
}

// Validation functions
function isValidName(name) {
  return /^[a-zA-Z\s]+$/.test(name.trim()) && name.trim().length > 1;
}

function isValidPhone(phone) {
  return /^[0-9]{10}$/.test(phone.trim());
}

/** Normalize to 10-digit Nepal mobile when possible. */
function normalizeContactPhone(raw) {
  if (raw == null || raw === "") return "";
  let d = String(raw).replace(/\D/g, "");
  if (d.length > 10 && d.startsWith("977")) d = d.slice(-10);
  if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  return d.length === 10 ? d : "";
}

/** Fallback: find 10-digit phone in full message text. */
function phoneFromMessage(text) {
  const m = text.match(/\b(?:\+?977[-\s]?)?(9\d{9})\b/);
  if (m) return m[1];
  const chunks = text.match(/\d[\d\s-]{8,}\d/g) || [];
  for (const chunk of chunks) {
    const norm = normalizeContactPhone(chunk);
    if (norm) return norm;
  }
  return "";
}

app.get("/donors-json", (_req, res) => {
  try {
    const donors = getDonors();
    res.json({ file: DB_ABS, count: donors.length, donors });
  } catch (e) {
    res.status(500).json({ error: e.message, file: DB_ABS });
  }
});

const GROQ_TIMEOUT_MS = 14000;

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("GROQ_TIMEOUT")), ms)
    ),
  ]);
}

app.post("/webhook", async (req, res) => {
  const body = req.body && req.body.Body;
  if (typeof body !== "string" || !body.trim()) {
    console.warn("[webhook] missing Body (media-only or wrong Content-Type?)");
    sendTwiml(
      res,
      "Please send a *text* message (not only a photo). I can read written requests and registration details."
    );
    return;
  }
  const userMessage = body.trim();
  const userPhone = req.body.From;

  console.log(`Message from ${userPhone}: ${userMessage}`);

  let replyText = "";
  let replyMessages = null;

  try {
    let understood;
    try {
      understood = await withTimeout(
        understandMessage(userMessage),
        GROQ_TIMEOUT_MS
      );
    } catch (e) {
      if (e.message === "GROQ_TIMEOUT") {
        console.error("[webhook] Groq timed out after", GROQ_TIMEOUT_MS, "ms");
        sendTwiml(
          res,
          "The assistant is taking too long. Please try again in a few seconds."
        );
        return;
      }
      throw e;
    }
    console.log("Gemini understood:", understood);

    if (understood.intent === "REGISTER") {
      const contactPhone =
        normalizeContactPhone(understood.phone) || phoneFromMessage(userMessage);

      if (understood.name && !isValidName(understood.name)) {
        replyText =
          "❌ Invalid name! Name should contain *letters only*, no numbers or special characters.\n\nPlease try again:\nRegister: [Name], [Blood Group], [Location], [Phone]";
      } else if (!understood.name || !understood.blood_group || !understood.location) {
        replyText =
          "🩸 *RaktaKosh Registration*\n\nSend *all* details in one message:\n\n_Register: [Name], [Blood Group], [Location], [10-digit Phone]_\n\nExample:\nRegister: Ram Sharma, A+, Kathmandu, 9801234567";
      } else if (!isValidPhone(contactPhone)) {
        replyText =
          "❌ Please include a valid *10-digit Nepal mobile* (e.g. 98xxxxxxxx) in the same message.\n\n_Register: [Name], [Blood Group], [Location], [Phone]_\n\nExample:\nRegister: Ram Sharma, A+, Kathmandu, 9801234567";
      } else {
        try {
          saveDonor({
            name: understood.name,
            blood_group: understood.blood_group,
            location: understood.location,
            phone: contactPhone,
            registered_at: new Date().toISOString(),
          });
        } catch (saveErr) {
          console.error("[donors] write failed:", saveErr.message, DB_ABS);
          sendTwiml(
            res,
            "Registration could not be saved (server file error). Please try again or contact support."
          );
          return;
        }
        replyText = `✅ *Registered Successfully!*\n\nName: ${understood.name}\nBlood Group: ${understood.blood_group}\nLocation: ${understood.location}\nPhone: ${contactPhone}\n\nThank you for joining RaktaKosh 🙏 You may be contacted in emergencies.`;
      }

    } else if (understood.intent === "REQUEST") {
      if (!understood.blood_group || !understood.location) {
        replyText =
          "🔍 *Blood Request*\n\nPlease send like this:\n\n_Need: [Blood Group] in [Location]_\n\nExample:\nNeed: O+ in Lalitpur";
      } else {
        const matches = findDonors(understood.blood_group, understood.location);
        if (matches.length === 0) {
          replyText = `😔 No donors found for *${understood.blood_group}* in *${understood.location}* right now.\n\nPlease also contact your nearest blood bank.`;
        } else {
          replyMessages = splitMatchesIntoMessages(
            matches,
            understood.blood_group,
            understood.location,
            "request"
          );
        }
      }

    } else if (understood.intent === "EMERGENCY") {
      if (!understood.blood_group || !understood.location) {
        replyText =
          "🚨 *EMERGENCY Blood Request*\n\nSend like this:\n\n_EMERGENCY: [Blood Group] in [Location]_\n\nExample:\nEMERGENCY: B- in Patan";
      } else {
        const matches = findDonors(understood.blood_group, understood.location);
        if (matches.length === 0) {
          replyText = `🚨 *EMERGENCY ALERT*\n\nNo donors found for *${understood.blood_group}* in *${understood.location}*.\n\nPlease immediately contact:\n📞 Nepal Red Cross: 01-4228094\n📞 Blood Bank Hotline: 16600`;
        } else {
          replyMessages = splitMatchesIntoMessages(
            matches,
            understood.blood_group,
            understood.location,
            "emergency"
          );
        }
      }

    } else {
      replyText =
        "👋 Welcome to *RaktaKosh* 🩸\n\nNepal's Blood Donor Network\n\nYou can:\n\n1️⃣ *Register as donor*\nSend: _Register: Your Name, Blood Group, Location, 10-digit Phone_\n\n2️⃣ *Request blood*\nSend: _Need: Blood Group in Location_\n\n3️⃣ *Emergency request*\nSend: _EMERGENCY: Blood Group in Location_";
    }

  } catch (error) {
    console.error("Full error:", JSON.stringify(error, null, 2));
    console.error("Error message:", error.message);
    console.error("Error stack:", error.stack);
    replyText = "Sorry, something went wrong. Please try again.";
  }

  if (replyMessages && replyMessages.length > 0) {
    sendTwimlMessages(res, replyMessages);
  } else {
    sendTwiml(res, replyText);
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 RaktaKosh bot running on port ${PORT}`);
  console.log(`📁 Donor database (this process writes HERE): ${DB_ABS}`);
  console.log(`   Tip: open http://localhost:${PORT}/donors-json to see what this server has saved.`);
});