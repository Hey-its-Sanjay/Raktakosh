const Groq = require("groq-sdk");

const groq = new Groq({ apiKey: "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" });

async function understandMessage(userMessage) {
  const completion = await groq.chat.completions.create({
    model: "llama-3.3-70b-versatile",
    messages: [
      {
        role: "system",
        content: `You are RaktaKosh, a blood donation assistant for Nepal.
Analyze the WhatsApp message and return ONLY a JSON object, nothing else. No explanation, no markdown, just raw JSON.

Return one of these formats:
If user wants to register as donor: {"intent": "REGISTER", "name": "", "blood_group": "", "location": "", "phone": ""}
(phone must be the donor contact number as 10 digits, e.g. 9801234567; strip spaces/dashes/+977 if present.)
If user wants to request blood: {"intent": "REQUEST", "blood_group": "", "location": ""}
If user sends emergency: {"intent": "EMERGENCY", "blood_group": "", "location": ""}
If unclear: {"intent": "UNKNOWN"}

Fill in the fields if mentioned. Leave empty string if not mentioned.`
      },
      {
        role: "user",
        content: userMessage
      }
    ],
    temperature: 0.1,
  });

  const text = completion.choices[0].message.content.trim();
  const clean = text.replace(/```json|```/g, "").trim();
  try {
    return JSON.parse(clean);
  } catch {
    console.error("[groq] bad JSON, raw:", clean.slice(0, 200));
    return { intent: "UNKNOWN" };
  }
}

exports.understandMessage = understandMessage;