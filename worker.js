
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Discovery-Secret"
};

function response(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json"
    }
  });
}

function cleanText(value = "") {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function getTag(block, tag) {
  const regex = new RegExp(
    `<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`,
    "i"
  );
  const match = block.match(regex);
  return match ? cleanText(match[1]) : "";
}

function extractFeedItems(xml) {
  const blocks = [
    ...xml.matchAll(/<item\b[\s\S]*?<\/item>/gi),
    ...xml.matchAll(/<entry\b[\s\S]*?<\/entry>/gi)
  ];

  return blocks.slice(0, 12).map(match => {
    const block = match[0];

    let link = getTag(block, "link");

    if (!link) {
      const atomLink = block.match(/<link[^>]+href=["']([^"']+)["']/i);
      if (atomLink) link = atomLink[1];
    }

    const description =
      getTag(block, "description") ||
      getTag(block, "summary") ||
      getTag(block, "content:encoded") ||
      getTag(block, "content");

    return {
      title: getTag(block, "title"),
      link,
      description
    };
  }).filter(item => item.title && item.link);
}

async function sha256(value) {
  const data = new TextEncoder().encode(value);
  const hash = await crypto.subtle.digest("SHA-256", data);

  return [...new Uint8Array(hash)]
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");
}


async function supabaseRequest(env, path, options = {}) {
  const url = `${env.SUPABASE_URL}/rest/v1/${path}`;

  const result = await fetch(url, {
    ...options,
    headers: {
      "apikey": env.SUPABASE_SERVICE_ROLE_KEY,
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });

  const text = await result.text();

  if (!result.ok) {
    throw new Error(`Supabase error ${result.status}: ${text}`);
  }

  return text ? JSON.parse(text) : null;
}

  const text = await result.text();

  if (!result.ok) {
    throw new Error(`Supabase error ${result.status}: ${text}`);
  }

  return text ? JSON.parse(text) : null;
}

async function analyzeOpportunity(env, source, item) {
  const prompt = `
You are a careful global legal opportunities research assistant.

Analyze the following RSS item and determine whether it describes a genuine opportunity.

Accept opportunities such as:
scholarships, internships, jobs, competitions, conferences, training,
grants, calls for applications, tenders, fellowships and research programmes.

Reject ordinary news, opinions, advertisements and general articles.

Never invent information. Use null when a fact is not available.
Do not invent deadlines, eligibility requirements, organizations or application links.
Only use information supported by the supplied content.

SOURCE:
${source.source_name}
${source.source_url}

ITEM TITLE:
${item.title}

ITEM LINK:
${item.link}

ITEM DESCRIPTION:
${item.description}

Return the result using the required JSON structure.
`;

  const result = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${env.OPENAI_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: "gpt-4.1-mini",
      input: prompt,
      text: {
        format: {
          type: "json_schema",
          name: "legal_opportunity_analysis",
          strict: true,
          schema: {
            type: "object",
            additionalProperties: false,
            properties: {
              is_opportunity: { type: "boolean" },
              title: { type: ["string", "null"] },
              organization: { type: ["string", "null"] },
              category: {
                type: "string",
                enum: [
                  "scholarship",
                  "internship",
                  "job",
                  "competition",
                  "conference",
                  "training",
                  "grant",
                  "call",
                  "tender",
                  "fellowship",
                  "research",
                  "other"
                ]
              },
              country: { type: ["string", "null"] },
              summary: { type: ["string", "null"] },
              eligibility: { type: ["string", "null"] },
              deadline: { type: ["string", "null"] },
              application_url: { type: ["string", "null"] },
              confidence: { type: "number" },
              analysis: { type: "string" },
              verification_notes: { type: "string" }
            },
            required: [
              "is_opportunity",
              "title",
              "organization",
              "category",
              "country",
              "summary",
              "eligibility",
              "deadline",
              "application_url",
              "confidence",
              "analysis",
              "verification_notes"
            ]
          }
        }
      }
    })
  });

  const body = await result.json();

  if (!result.ok) {
    throw new Error(body.error?.message || "OpenAI analysis failed");
  }

  const output = body.output
    ?.flatMap(item => item.content || [])
    .find(item => item.type === "output_text");

  if (!output?.text) {
    throw new Error("AI returned no analysis text");
  }

  return JSON.parse(output.text);
}

async function discover(env) {
  const sources = await supabaseRequest(
    env,
    "opportunity_sources?select=id,source_name,source_url,platform,access_method,notes&is_active=eq.true"
  );

  let scanned = 0;
  let inserted = 0;
  let rejectedByAI = 0;
  let duplicates = 0;
  const errors = [];

  for (const source of sources || []) {
    try {
      if (!source.source_url) continue;

      const feedResponse = await fetch(source.source_url, {
        headers: {
          "User-Agent": "THAJFRANK-Legal-Portal/1.0"
        }
      });

      if (!feedResponse.ok) {
        throw new Error(`Feed returned HTTP ${feedResponse.status}`);
      }

      const xml = await feedResponse.text();
      const items = extractFeedItems(xml);

      for (const item of items) {
        scanned++;

        try {
          const dedupeKey = await sha256(
            `${item.link.trim().toLowerCase()}`
          );

          const existing = await supabaseRequest(
            env,
            `opportunities?select=id&dedupe_key=eq.${dedupeKey}&limit=1`
          );

          if (existing?.length) {
            duplicates++;
            continue;
          }

          const analysis = await analyzeOpportunity(env, source, item);

          if (!analysis.is_opportunity || !analysis.title) {
            rejectedByAI++;
            continue;
          }

          const confidence = Math.max(
            0,
            Math.min(100, Number(analysis.confidence) || 0)
          );

          const record = {
            title: analysis.title,
            organization: analysis.organization,
            category: analysis.category || "other",
            country: analysis.country,
            summary: analysis.summary,
            description: item.description,
            eligibility: analysis.eligibility,
            deadline: analysis.deadline || null,
            application_url: analysis.application_url || item.link,
            source_url: item.link,
            source_id: source.id,
            discovery_method: "AI_RSS",
            status: "pending_review",
            discovered_by_ai: true,
            ai_confidence: confidence,
            ai_analysis: analysis.analysis,
            verification_notes: analysis.verification_notes,
            dedupe_key: dedupeKey,
            ai_discovered_at: new Date().toISOString()
          };

          await supabaseRequest(env, "opportunities", {
            method: "POST",
            headers: {
              "Prefer": "return=minimal"
            },
            body: JSON.stringify(record)
          });

          inserted++;

        } catch (itemError) {
          errors.push({
            source: source.source_name,
            item: item.title,
            error: itemError.message
          });
        }
      }

      await supabaseRequest(
        env,
        `opportunity_sources?id=eq.${source.id}`,
        {
          method: "PATCH",
          headers: {
            "Prefer": "return=minimal"
          },
          body: JSON.stringify({
            last_checked_at: new Date().toISOString()
          })
        }
      );

    } catch (sourceError) {
      errors.push({
        source: source.source_name,
        error: sourceError.message
      });
    }
  }

  return {
    service: "THAJFRANK LEGAL PORTAL",
    status: "completed",
    scanned,
    inserted,
    duplicates,
    rejectedByAI,
    errors
  };
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: CORS_HEADERS
      });
    }

    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      return response({
        service: "THAJFRANK LEGAL PORTAL",
        status: "online",
        message: "Portal backend is operational."
      });
    }

    if (request.method === "POST" && url.pathname === "/discover") {
      if (
        !env.DISCOVERY_TRIGGER_SECRET ||
        request.headers.get("X-Discovery-Secret") !==
          env.DISCOVERY_TRIGGER_SECRET
      ) {
        return response({ error: "Unauthorized access" }, 401);
      }

      try {
        const result = await discover(env);
        return response(result);
      } catch (error) {
        return response({
          service: "THAJFRANK LEGAL PORTAL",
          status: "error",
          message: error.message
        }, 500);
      }
    }

    return response({
      error: "Route not found"
    }, 404);
  }
};
