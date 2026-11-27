// The Magical Camera API. One function, actions chosen by `action` in the JSON body.
// login   {username, pin}                         -> {token, username}
// conjure {token, photo(b64 jpeg), reflection, plateId, takenAt, lat, lon}
//         -> {creature, imageUrl}   (photo read by a vision model, creature painted in by an image model)
//         -> {creature, needsBake:true} when the painter is unavailable (client bakes a clockwork creature, then calls save)
// save    {token, image(b64 jpeg), plateId, takenAt, lat, lon, meta} -> {creature, imageUrl}
// list    {username?}                              -> {walkers, creatures}
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import { InferenceClient } from "npm:@huggingface/inference@4.13.32";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const HF = Deno.env.get("HF_TOKEN") || "";
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });

const MOODS = ["angry", "sleepy", "calm", "joyful", "sad", "anxious", "curious", "grateful", "quiet"];
const VISION = ["google/gemma-4-31B-it", "Qwen/Qwen2.5-VL-7B-Instruct", "google/gemma-3-12b-it", "Qwen/Qwen3-VL-4B-Instruct", "Qwen/Qwen3.5-27B"];   // providers come and go: first live one wins
const PAINTERS = ["black-forest-labs/FLUX.1-Kontext-dev", "black-forest-labs/FLUX.2-dev"];
// Art styles, written as plain descriptions of how the reference games look (no names, no copied art).
// One is picked at random per creature, so the camera has range.
// Two looks Yacoub liked in the bake-off (18 Nov): "toy in the real world" (village, pocket) and
// "whole photo becomes an illustration" (storybook, forest). All four stay in random rotation for testing.
const STYLES: Record<string, string> = {
  storybook: "a hand-drawn storybook illustration with warm, loose ink linework, soft watercolour washes and a muted, earthy palette, slightly whimsical proportions",   // Professor Layton
  village: "a soft, rounded, toy-like look with simple chunky shapes, matte pastel colours and gentle ambient light",                                                   // Animal Crossing
  forest: "a painterly hand-drawn animation look with soft gouache colours, gentle natural light and a calm, quiet mood",                                              // Ghibli forest spirits
  pocket: "a clean cel-shaded creature design with a bold, simple silhouette, flat bright colours and a thin dark outline",                                           // collectible creature games
};

async function sha(s: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
const b64ToBytes = (b64: string) => Uint8Array.from(atob(b64.replace(/^data:[^,]+,/, "")), (c) => c.charCodeAt(0));
const publicUrl = (path: string) => db.storage.from("prints").getPublicUrl(path).data.publicUrl;

async function walkerFromToken(token: string) {
  if (!token) return null;
  const { data } = await db.from("walker_secrets").select("username").eq("token_hash", await sha(token)).maybeSingle();
  return data?.username ?? null;
}

const ELEMENTS = ["Water", "Stone", "Leaf", "Ember", "Sky", "City"];
const RARITY: Record<string, string> = { common: "", uncommon: " It has one unusual, memorable detail.", rare: " It has striking, unusual colouring and one remarkable feature.", legendary: " It is majestic and otherworldly, with a unique, remarkable feature that makes it unforgettable." };

async function readPhoto(photoB64: string, reflection: string, element?: string) {
  const ask = `You are the spirit inside a magical clockwork camera. A walker photographed a place where a creature might hide, then wrote how their walk felt.
Their reflection: """${(reflection || "").slice(0, 500)}"""
Look at the photo. Pick the single most interesting real object or surface in it (a branch, a doorway, a wall, a lamp, a puddle...).
Decide the walker's mood from the reflection, choosing exactly one of: ${MOODS.join(", ")}. If nothing fits, use quiet.
${element && ELEMENTS.includes(element) ? `This creature's element is ${element}.` : `Choose the creature's element from what the photo and place suggest, exactly one of: ${ELEMENTS.join(", ")}.`} The element only inspires it, loosely; never make it literal (an Ember creature is not a candle or a flame).
Invent ONE creature that is born from that object and carries that mood, e.g. a branch + relaxed = a calm mossy twig creature; a branch + frustrated = a smouldering ember-bark creature. Surprise me: it can be any kind of creature, as long as it is a living, animal-like being, never a person, a plant or a ghost.
Reply with JSON only, no prose:
{"subject":"the object, 1-3 words","material":"what the creature is made of, 2-5 words","where":"left|center|right","height":"top|middle|bottom","mood":"one mood","kind":"a 1-2 word species name, Title Case","name":"a short invented given name","lore":"one sentence of lore, under 20 words, present tense","look":"what the creature looks like, under 20 words","element":"one element"}`;
  let lastErr = "";
  for (const model of VISION) {
    const t0 = Date.now();
    try {
      const res = await fetch("https://router.huggingface.co/v1/chat/completions", {
        method: "POST", headers: { Authorization: `Bearer ${HF}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model, max_tokens: 1200, temperature: 0.8,
          messages: [{ role: "user", content: [{ type: "text", text: ask }, { type: "image_url", image_url: { url: "data:image/jpeg;base64," + photoB64.replace(/^data:[^,]+,/, "") } }] }] }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
      const r = await res.json();
      const txt = String(r.choices?.[0]?.message?.content || "").replace(/<think>[\s\S]*?<\/think>/g, "");
      const m = String(txt).match(/\{[\s\S]*\}/);
      if (!m) throw new Error("no json: " + String(txt).slice(0, 120));
      const o = JSON.parse(m[0]);
      if (!MOODS.includes(o.mood)) o.mood = "quiet";
      if (element && ELEMENTS.includes(element)) o.element = element; else if (!ELEMENTS.includes(o.element)) o.element = null;
      o.vision = model; o.ms_vision = Date.now() - t0; o.vision_tried = VISION.indexOf(model) + 1;
      return o;
    } catch (e) { lastErr = `${model}: ${(e as Error).message}`; console.warn("vision failed", lastErr); }
  }
  throw new Error("vision unavailable: " + lastErr);
}

async function paint(photoB64: string, c: Record<string, string>, wantStyle?: string, wantPainter?: string) {
  const hf = new InferenceClient(HF);
  const spot = `${c.where === "center" ? "centre" : c.where} ${c.height === "middle" ? "middle" : c.height === "top" ? "upper part" : "lower part"}`;
  const styleKey = wantStyle && STYLES[wantStyle] ? wantStyle : Object.keys(STYLES)[Math.floor(Math.random() * Object.keys(STYLES).length)];
  const prompt = `Add one ${c.mood} creature to this photo: ${c.look}. It is born from the ${c.subject} and made partly of ${c.material}. It is a living, animal-like creature, solid and fully visible, at the ${spot} of the scene, on or beside the ${c.subject}, lit like the photo, with a soft shadow where it touches. Draw the creature as ${STYLES[styleKey]}.${RARITY[c.rarity] || ""} Exactly one creature. Keep everything else in the photo unchanged.`;
  let lastErr = "";
  const order = wantPainter ? [wantPainter] : (Math.random() < 0.5 ? PAINTERS : [...PAINTERS].reverse());   // testing: both painters in rotation, other one is the fallback
  for (const model of order) {
    const t0 = Date.now();
    try {
      const blob = await hf.imageToImage({ model, inputs: new Blob([b64ToBytes(photoB64)], { type: "image/jpeg" }), parameters: { prompt } });
      return { bytes: new Uint8Array(await blob.arrayBuffer()), type: blob.type || "image/jpeg", painter: model, style: styleKey, prompt, spot, ms_paint: Date.now() - t0, fallback: model !== order[0], requested: wantPainter || null };
    } catch (e) { lastErr = `${model}: ${(e as Error).message}`; console.warn("paint failed", lastErr); }
  }
  throw new Error("painter unavailable: " + lastErr);
}

async function store(username: string, b: Record<string, unknown>, bytes: Uint8Array, type: string, meta: Record<string, unknown>) {
  const ext = type.includes("png") ? "png" : type.includes("webp") ? "webp" : "jpg";
  const path = `${username}/${String(b.plateId).replace(/[^a-zA-Z0-9_-]/g, "")}.${ext}`;
  const up = await db.storage.from("prints").upload(path, bytes, { contentType: type, upsert: true });
  if (up.error) throw up.error;
  const row = {
    username, plate_id: String(b.plateId), taken_at: b.takenAt ? new Date(Number(b.takenAt)).toISOString() : null,
    kind: meta.kind, name: meta.name, mood: meta.mood, subject: meta.subject ?? null, lore: meta.lore, reflection: String(b.reflection ?? meta.reflection ?? "").slice(0, 600),
    painter: meta.painter, lat: b.lat ?? null, lon: b.lon ?? null, image_path: path,
    element: meta.element ?? null, rarity: meta.rarity ?? null, gen: meta.gen ?? null,
  };
  const { data, error } = await db.from("creatures").upsert(row, { onConflict: "username,plate_id" }).select().single();
  if (error) throw error;
  return { creature: data, imageUrl: publicUrl(path) + "?v=" + Date.now() };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  let b: Record<string, any>;
  try { b = await req.json(); } catch { return json({ error: "Send JSON." }, 400); }
  try {
    if (b.action === "login") {
      const u = String(b.username || "").trim().toLowerCase(), pin = String(b.pin || "");
      if (!/^[a-z0-9_]{2,20}$/.test(u)) return json({ error: "Names are 2 to 20 letters, numbers or _." }, 400);
      if (!/^\d{4}$/.test(pin)) return json({ error: "The PIN is 4 digits." }, 400);
      const ph = await sha("rpgwalk:" + u + ":" + pin), token = crypto.randomUUID() + crypto.randomUUID();
      const { data: sec } = await db.from("walker_secrets").select("pin_hash").eq("username", u).maybeSingle();
      if (sec && sec.pin_hash !== ph) return json({ error: "That name is taken, or the PIN is wrong." }, 403);
      if (!sec) {
        const w = await db.from("walkers").insert({ username: u });
        if (w.error) return json({ error: "That name is taken, or the PIN is wrong." }, 403);
        await db.from("walker_secrets").insert({ username: u, pin_hash: ph, token_hash: await sha(token) });
      } else await db.from("walker_secrets").update({ token_hash: await sha(token) }).eq("username", u);
      return json({ token, username: u, created: !sec });
    }
    if (b.action === "list") {
      const { data: walkers } = await db.from("walkers").select("username,created_at").order("created_at");
      let q = db.from("creatures").select("*").order("created_at", { ascending: false }).limit(200);
      if (b.username) q = q.eq("username", String(b.username).toLowerCase());
      const { data: creatures } = await q;
      return json({ walkers, creatures: (creatures || []).map(({ reflection: _private, ...c }) => ({ ...c, imageUrl: publicUrl(c.image_path) })) });   // reflections stay private
    }
    const username = await walkerFromToken(String(b.token || ""));
    if (!username) return json({ error: "Sign in again." }, 401);
    if (b.action === "conjure") {
      if (!HF) return json({ error: "The server has no Hugging Face token yet." }, 503);
      const meta: Record<string, any> = await readPhoto(b.photo, b.reflection, b.element);
      if (b.rarity && b.rarity in RARITY) meta.rarity = b.rarity;
      try {
        const p = await paint(b.photo, meta, b.style, b.painter);   // style/painter overrides are for side-by-side tests
        meta.painter = p.painter + " · " + p.style;
        meta.gen = {   // every variable behind this image, so a 👍 or 👎 can be traced back to what made it
          at: new Date().toISOString(), app: String(b.app || ""), engine: "hf",
          vision: meta.vision, vision_tried: meta.vision_tried, ms_vision: meta.ms_vision, vision_temperature: 0.8,
          painter: p.painter, painter_fallback: p.fallback, painter_requested: p.requested, style: p.style, ms_paint: p.ms_paint,
          prompt: p.prompt, spot: p.spot, subject: meta.subject, material: meta.material, look: meta.look, mood: meta.mood,
          element: meta.element, element_given: b.element ?? null, rarity: meta.rarity ?? null, wild: !!b.rarity,
          reflection_len: String(b.reflection || "").length, photo_kb: Math.round(String(b.photo || "").length * 0.75 / 1024),
        };
        return json(await store(username, b, p.bytes, p.type, meta));
      } catch (e) {
        return json({ creature: meta, needsBake: true, why: (e as Error).message });
      }
    }
    if (b.action === "rate") {   // 👍 / 👎 with an optional comment, on the walker's own creature
      const v = Number(b.vote);
      if (v !== 1 && v !== -1 && v !== 0) return json({ error: "Vote is 1, -1 or 0." }, 400);
      const { data, error } = await db.from("creatures").update({ rating: v || null, rating_note: String(b.note || "").slice(0, 600) || null, rated_at: new Date().toISOString() })
        .eq("username", username).eq("plate_id", String(b.plateId)).select("id").maybeSingle();
      if (error) throw error;
      return json({ ok: !!data });
    }
    if (b.action === "bakeoff") {   // test bench: one photo, every painter x every style, side by side
      if (!HF) return json({ error: "The server has no Hugging Face token yet." }, 503);
      const meta: Record<string, any> = await readPhoto(b.photo, b.reflection);
      const stamp = Date.now(), jobs: Promise<Record<string, unknown>>[] = [];
      for (const painter of PAINTERS) for (const style of Object.keys(STYLES)) jobs.push((async () => {
        try {
          const p = await paint(b.photo, meta, style, painter);
          const path = `bakeoff/${username}/${stamp}-${painter.split("/")[1]}-${style}.jpg`;
          const up = await db.storage.from("prints").upload(path, p.bytes, { contentType: p.type, upsert: true });
          if (up.error) throw up.error;
          return { painter, style, url: publicUrl(path) };
        } catch (e) { return { painter, style, error: (e as Error).message.slice(0, 160) }; }
      })());
      return json({ creature: meta, results: await Promise.all(jobs) });
    }
    if (b.action === "save") {
      return json(await store(username, b, b64ToBytes(b.image), "image/jpeg", b.meta || {}));
    }
    return json({ error: "Unknown action." }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: (e as Error).message || "Something broke." }, 500);
  }
});
