module.exports = async function detectionsHandler(req, res) {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_ANON_KEY;

  if (!url || !key) {
    res.statusCode = 500;
    return res.end(JSON.stringify({ error: "Missing Supabase env vars" }));
  }

  const endpoint = `${url.replace(/\/$/, "")}/rest/v1/detections`;
  const headers = {
    apikey: key,
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
  };

  if (req.method === "GET") {
    const r = await fetch(`${endpoint}?select=*&order=created_at.desc&limit=50`, { headers });
    const data = await r.text();
    res.setHeader("Content-Type", "application/json");
    res.statusCode = r.status;
    return res.end(data);
  }

  if (req.method === "POST") {
    let body = req.body;
    if (typeof body === "string") body = JSON.parse(body || "{}");
    const rows = Array.isArray(body) ? body : [body];

    const r = await fetch(endpoint, {
      method: "POST",
      headers: { ...headers, Prefer: "return=representation" },
      body: JSON.stringify(rows),
    });
    const data = await r.text();
    res.setHeader("Content-Type", "application/json");
    res.statusCode = r.status;
    return res.end(data);
  }

  res.setHeader("Allow", "GET, POST");
  res.statusCode = 405;
  res.end();
};