/**
 * background.js — MV3 Service Worker
 *
 * This is a minimal service worker required by Manifest V3.
 * It currently serves as a message relay and lifecycle logger.
 *
 * Chrome MV3 extensions cannot use persistent background pages; instead they
 * use short-lived service workers that wake up on demand. All automation logic
 * lives in contentScript.js (injected into Oracle pages) and popup.js.
 */

self.addEventListener('install', () => {
  console.log('Oracle Expenses service worker installed');
});

self.addEventListener('activate', () => {
  console.log('Oracle Expenses service worker activated');
});

/**
 * Generic message listener.
 * Handles AI expense classification via Groq API, and relays other messages.
 */
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message && message.action === 'classifyExpenseWithAI') {
    handleClassifyExpense(message.data)
      .then(result => sendResponse(result))
      .catch(err => sendResponse({ error: err.message || 'Unknown error' }));
    return true;
  }
  if (message && message.action === 'testGroqApiKey') {
    testGroqKey(message.apiKey)
      .then(result => sendResponse(result))
      .catch(err => sendResponse({ ok: false, error: err.message || 'Unknown error' }));
    return true;
  }
  console.log('Background received message:', message, 'from', sender);
  sendResponse({ received: true });
});

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
// llama-3.3-70b-versatile: Groq's largest free model — 128k context, strong reasoning.
// Used for classification. llama-3.1-8b-instant is kept for fast/cheap calls (e.g. test key).
const CLASSIFY_MODEL = 'llama-3.3-70b-versatile';
const FAST_MODEL = 'llama-3.1-8b-instant';

function resolveProvider(key) {
  return { url: GROQ_URL, model: CLASSIFY_MODEL, name: 'Groq' };
}

async function callChatCompletion(key, messages, maxTokens = 80, model = CLASSIFY_MODEL) {
  const response = await fetch(GROQ_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${key}` },
    body: JSON.stringify({ model, messages, max_tokens: maxTokens, temperature: 0 })
  });
  if (!response.ok) {
    const errText = await response.text();
    let msg = `HTTP ${response.status}`;
    try { msg = JSON.parse(errText)?.error?.message || msg; } catch (e) {}
    throw new Error(msg);
  }
  const data = await response.json();
  return (data?.choices?.[0]?.message?.content || '').trim();
}

async function testGroqKey(apiKey) {
  const key = (apiKey || '').trim();
  if (!key) return { ok: false, error: 'No API key provided.' };
  try {
    // Use the fast model for the test call — no need for compound-beta here.
    const reply = await callChatCompletion(key, [{ role: 'user', content: 'Reply with the single word OK.' }], 5, FAST_MODEL);
    return { ok: true, reply, provider: 'Groq' };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function handleClassifyExpense({ merchant, description, amount, date, location, availableTypes }) {
  let apiKey = '';
  try {
    const stored = await chrome.storage.local.get(['groqApiKey', 'geminiApiKey']);
    // Support both new (groqApiKey) and old (geminiApiKey) storage keys during transition.
    apiKey = (stored.groqApiKey || stored.geminiApiKey || '').trim();
  } catch (e) {}

  if (!apiKey) {
    return { error: 'No Groq API key found. Open the popup, paste your Groq key (gsk_...) and wait for "Auto-saved".' };
  }

  const typesList = availableTypes.map((t, i) => `${i + 1}. ${t.text}`).join('\n');

  // System message: role + classification guidance + output contract.
  const systemMsg = `You are a corporate expense classification expert for Oracle HCM expense reports.
Your job: given an expense and a numbered list of available expense types, pick the single best-matching type and write a concise professional description.

If the merchant name is unfamiliar or ambiguous, research it before deciding — understanding what the merchant sells is essential to correct classification.

Common merchant → category patterns (use as guidance, not hard rules):
- Ride-hailing rides (Uber, Lyft, 99, Grab, Bolt, Cabify, inDriver) → ground transportation / taxi
- Food delivery & restaurants (Uber Eats, iFood, DoorDash, GrubHub, any restaurant or cafe) → meals / business meals
- Meals: use "Meal - Abroad" ONLY if the expense location is outside the United States. For any US location (any US city, state, or territory) use a domestic meal type such as "Meal - Travel" or "Meal - Team". Never use "Meal - Abroad" for a US location.
- Hotels, Airbnb, short-term rentals → lodging / hotel
- Airlines, train / bus tickets → airfare / transportation
- Cloud platforms & SaaS (AWS, Azure, GCP, any software subscription) → technology / software
- Bank fees, foreign transaction fees, currency conversion fees → bank charges / fees
- Parking, tolls, fuel → transportation / parking
- Phone bills, internet, mobile data → telecom / telephone
- Office supplies, stationery, printing → office supplies
- Conferences, training courses, books → professional development / training

Always match to the closest option in the provided list — copy the type name verbatim.

Respond with ONLY a valid JSON object, no other text:
{"type": "<exact text from the list>", "description": "<concise professional description, max 10 words>"}`;

  // User message: the actual expense data.
  const userMsg = `Classify this expense:
- Merchant: ${merchant || 'N/A'}
- Original description: ${description || 'N/A'}
- Amount: ${amount || 'N/A'}
- Date: ${date || 'N/A'}
- Expense location: ${location || 'N/A'}

Available expense types:
${typesList}`;

  let aiText;
  try {
    aiText = await callChatCompletion(
      apiKey,
      [{ role: 'system', content: systemMsg }, { role: 'user', content: userMsg }],
      300,    // more tokens — allow the model room to reason before the JSON
      CLASSIFY_MODEL
    );
  } catch (e) {
    throw new Error(`Groq API error: ${e.message}`);
  }

  if (!aiText) {
    return { error: 'Empty response from AI' };
  }

  // Parse JSON response — strip markdown code fences if present
  let parsed = {};
  try {
    const jsonStr = aiText.replace(/```(?:json)?/gi, '').replace(/```/g, '').trim();
    parsed = JSON.parse(jsonStr);
  } catch (e) {
    // Fallback: treat the whole response as a type name with no description
    parsed = { type: aiText, description: '' };
  }

  const typeGuess = (parsed.type || '').trim();
  const aiDescription = (parsed.description || '').trim();

  // Find the best matching type: exact match first, then partial
  const typeLower = typeGuess.toLowerCase();
  const matchedType =
    availableTypes.find(t => t.text.toLowerCase() === typeLower) ||
    availableTypes.find(t => typeLower.includes(t.text.toLowerCase()) || t.text.toLowerCase().includes(typeLower));

  return { matchedType: matchedType || null, aiResponse: typeGuess, aiDescription };
}
