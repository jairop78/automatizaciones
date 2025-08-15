
/**
 * Outbound Voice Agent Server (Railway-ready)
 * - Handles Twilio voice webhook (/voice-outbound, /handle-gather)
 * - Recording & status callbacks (/recording-callback, /status-callback)
 * - Uses ElevenLabs for TTS, OpenAI for intent+reply, Whisper for transcription, Supabase for persistence
 *
 * Fill .env with required keys (see .env.example)
 */

const express = require('express');
const dotenv = require('dotenv');
const axios = require('axios');
const FormData = require('form-data');
const { createClient } = require('@supabase/supabase-js');
const twilio = require('twilio');

dotenv.config();
const app = express();
app.use(express.urlencoded({ extended: true }));
app.use(express.json());

const {
  TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_PHONE_NUMBER,
  SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
  ELEVENLABS_API_KEY, ELEVENLABS_VOICE_ID,
  OPENAI_API_KEY,
  PORT = 8080, BASE_URL, AUDIO_BUCKET = 'audio'
} = process.env;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('Missing Supabase vars. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY');
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
const twilioClient = twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN);

const OPENAI_BASE = 'https://api.openai.com/v1';

// Helper: generate TTS with ElevenLabs and upload to Supabase Storage; returns public URL
async function ttsElevenLabs(text) {
  const body = { text, voice_settings: { stability: 0.5, similarity_boost: 0.7 } };
  const resp = await axios.post(`https://api.elevenlabs.io/v1/text-to-speech/${ELEVENLABS_VOICE_ID}`, body, {
    headers: { 'xi-api-key': ELEVENLABS_API_KEY, 'Accept': 'audio/mpeg', 'Content-Type': 'application/json' },
    responseType: 'arraybuffer'
  });
  const buf = Buffer.from(resp.data);
  const path = `tts/tts_${Date.now()}_${Math.random().toString(36).slice(2)}.mp3`;
  const { error } = await supabase.storage.from(AUDIO_BUCKET).upload(path, buf, { contentType: 'audio/mpeg', upsert: true });
  if (error) throw error;
  const { data } = supabase.storage.from(AUDIO_BUCKET).getPublicUrl(path);
  return data.publicUrl;
}

// Helper: call OpenAI Chat (gpt-4o-mini) for replies or intent detection
async function openaiChat(messages, system = '', temperature = 0.3) {
  const payload = { model: 'gpt-4o-mini', messages: system ? [{ role: 'system', content: system }, ...messages] : messages, temperature };
  const res = await axios.post(`${OPENAI_BASE}/chat/completions`, payload, { headers: { Authorization: `Bearer ${OPENAI_API_KEY}`, 'Content-Type': 'application/json' } });
  if (res.status >= 400) throw new Error('OpenAI error ' + res.status);
  return res.data.choices[0].message.content.trim();
}

// Helper: transcribe recording URL with OpenAI Whisper (multipart)
async function whisperTranscribe(recordingUrl) {
  // Download recording with Twilio Basic Auth (recordingUrl without extension)
  const urlMp3 = `${recordingUrl}.mp3`;
  const audioResp = await axios.get(urlMp3, { responseType: 'arraybuffer', auth: { username: TWILIO_ACCOUNT_SID, password: TWILIO_AUTH_TOKEN } });
  const fd = new FormData();
  fd.append('model', 'whisper-1');
  fd.append('file', audioResp.data, { filename: 'recording.mp3', contentType: 'audio/mpeg' });
  const r = await axios.post(`${OPENAI_BASE}/audio/transcriptions`, fd, { headers: { Authorization: `Bearer ${OPENAI_API_KEY}`, ...fd.getHeaders() } });
  return r.data.text;
}

// TwiML helper
function twiml(inner) { return `<?xml version="1.0" encoding="UTF-8"?><Response>${inner}</Response>`; }

// System prompt for the sales agent
const SYSTEM_PROMPT = `Eres un agente de ventas experto en teléfonos. Amable, claro y persuasivo. Ofreces Aquila, Boreal y Cosmos. Sigue el flujo: saluda, pregunta marca, ofrece modelos, si cliente expresa intención de compra confirma y registra venta.`;
const INTENT_PROMPT = `Devuelve un JSON con campos: {"intent":"consulta_info|comparar|comprar|objecion|despedida|otro","brand":"<marca|null>","model":"<modelo|null>","confidence":0-1}`;

// Entry: Twilio will request this to get TwiML when placing a call
app.post('/voice-outbound', async (req, res) => {
  const potential_id = req.query.potential_id || null;
  const greet = 'Hola, soy tu asesor virtual. Trabajamos con Aquila, Boreal y Cosmos. ¿Qué marca te interesa?';
  try {
    const audioUrl = await ttsElevenLabs(greet);
    const xml = twiml(`<Play>${audioUrl}</Play><Gather input="speech" language="es-ES" action="/handle-gather?potential_id=${encodeURIComponent(potential_id)}" method="POST" timeout="6" speechTimeout="auto" /><Pause length="1"/><Redirect method="POST">/voice-outbound?potential_id=${encodeURIComponent(potential_id)}</Redirect>`);
    res.set('Content-Type','text/xml').send(xml);
  } catch (e) {
    res.set('Content-Type','text/xml').send(twiml(`<Say>${greet}</Say><Gather input="speech" action="/handle-gather?potential_id=${encodeURIComponent(potential_id)}" method="POST" />`));
  }
});

// Handle speech result from Twilio Gather
app.post('/handle-gather', async (req, res) => {
  const { SpeechResult, CallSid } = req.body;
  const potential_id = req.query.potential_id || null;
  const userText = SpeechResult || 'No se entendió';
  try {
    // Save user turn
    await supabase.from('dialog_turns').insert({ call_sid: CallSid, cliente_id: potential_id, role: 'user', content: userText });

    // Intent detection (best-effort)
    let intentObj = null;
    try {
      const raw = await openaiChat([{ role: 'user', content: `Detecta intención: "${userText}"` }], INTENT_PROMPT, 0);
      intentObj = JSON.parse(raw);
    } catch (e) {
      // ignore parse errors
    }

    // Generate reply using system prompt + catalog snapshot (simple)
    const brandsRes = await supabase.from('brands').select('name');
    const brands = brandsRes.data.map(b=>b.name).join(', ');
    const system = SYSTEM_PROMPT + ` Catalogo: ${brands}`;
    const reply = await openaiChat([{ role: 'user', content: userText }], system, 0.3);

    // Save assistant turn
    await supabase.from('dialog_turns').insert({ call_sid: CallSid, cliente_id: potential_id, role: 'assistant', content: reply });

    // If intent is comprar, attempt auto-sale (simple mapping)
    if (intentObj && intentObj.intent === 'comprar') {
      // try match product by model or brand
      const prods = await supabase.from('products').select('*');
      let product = null;
      if (intentObj.model) {
        product = prods.data.find(p => p.model.toLowerCase().includes(intentObj.model.toLowerCase()));
      }
      if (!product && intentObj.brand) {
        product = prods.data.find(p => p.brand_id === prods.data[0].brand_id); // fallback: first product
      }
      if (product) {
        await supabase.from('ventas').insert({ cliente_id: potential_id, producto_id: product.id, monto: product.price, detalles: { auto: true } });
        await supabase.from('llamadas').upsert({ call_sid: CallSid, cliente_id: potential_id, intencion_detectada: 'comprar', selected_brand: product.model, selected_model: product.model, monto: product.price }, { onConflict: 'call_sid' });
        if (potential_id) await supabase.from('clientes_potenciales').update({ estado_contacto: 'vendido' }).eq('id', potential_id);
      }
    }

    // TTS and respond
    const audioUrl = await ttsElevenLabs(reply);
    const xml = twiml(`<Play>${audioUrl}</Play><Gather input="speech" language="es-ES" action="/handle-gather?potential_id=${encodeURIComponent(potential_id)}" method="POST" timeout="6" speechTimeout="auto" /><Pause length="1"/><Redirect method="POST">/voice-outbound?potential_id=${encodeURIComponent(potential_id)}</Redirect>`);
    res.set('Content-Type','text/xml').send(xml);
  } catch (e) {
    console.error('handle-gather error', e.message);
    const fallback = 'Perdona, hubo un problema. ¿Podrías repetir?';
    res.set('Content-Type','text/xml').send(twiml(`<Say>${fallback}</Say><Gather input="speech" action="/handle-gather" method="POST" />`));
  }
});

// Recording callback: Twilio posts when recording is ready
app.post('/recording-callback', async (req, res) => {
  const { CallSid, RecordingUrl } = req.body;
  try {
    // store Twilio URL and upload to Supabase storage
    await supabase.from('llamadas').upsert({ call_sid: CallSid, url_audio: RecordingUrl }, { onConflict: 'call_sid' });
    const resp = await axios.get(`${RecordingUrl}.mp3`, { responseType: 'arraybuffer', auth: { username: TWILIO_ACCOUNT_SID, password: TWILIO_AUTH_TOKEN } });
    const buf = Buffer.from(resp.data);
    const path = `recordings/${CallSid}_${Date.now()}.mp3`;
    const { error } = await supabase.storage.from(AUDIO_BUCKET).upload(path, buf, { contentType: 'audio/mpeg', upsert: true });
    if (!error) {
      const { data } = supabase.storage.from(AUDIO_BUCKET).getPublicUrl(path);
      await supabase.from('llamadas').update({ url_audio: data.publicUrl }).eq('call_sid', CallSid);
    }
    // try Whisper transcription (best-effort)
    try {
      const text = await whisperTranscribe(RecordingUrl);
      await supabase.from('llamadas').update({ transcripcion: text }).eq('call_sid', CallSid);
    } catch (e) { console.warn('whisper failed', e.message); }
    res.sendStatus(200);
  } catch (e) {
    console.error('recording-callback', e.message);
    res.sendStatus(200);
  }
});

// Status callback: Twilio reports call status
app.post('/status-callback', async (req, res) => {
  const { CallSid, CallStatus, ErrorMessage } = req.body;
  try {
    await supabase.from('llamadas').upsert({ call_sid: CallSid, resultado: CallStatus, detalle_error: ErrorMessage || null }, { onConflict: 'call_sid' });
    res.sendStatus(200);
  } catch (e) {
    console.error('status-callback', e.message);
    res.sendStatus(200);
  }
});

app.get('/', (req, res) => res.json({ ok: true }));

app.listen(PORT, () => console.log('Server listening on', PORT));
