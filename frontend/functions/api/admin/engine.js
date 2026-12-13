// Proxy administracyjny do diagnostyki silnika AI (FastAPI + Ollama) na serwerze domowym.

const FASTAPI_BASE_URL = 'https://mvt-api.110187.xyz';
const SWAGGER_URL = `${FASTAPI_BASE_URL}/docs`;

export async function onRequest(context) {
  const { request, env } = context;
  const method = request.method;

  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  };

  if (method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const adminId = await getUserIdFromRequest(request);
    if (!adminId) {
      return jsonResponse({ error: 'Authentication required' }, 401, corsHeaders);
    }

    const adminUser = await env.db.prepare('SELECT role FROM users WHERE id = ?').bind(adminId).first();
    if (!adminUser || adminUser.role !== 'admin') {
      return jsonResponse({ error: 'Admin access required' }, 403, corsHeaders);
    }

    if (method === 'GET') {
      try {
        const res = await fetch(`${FASTAPI_BASE_URL}/admin/engine/status`, {
          method: 'GET',
          headers: { 'X-API-Key': env.MVT_API_KEY || '' },
          signal: AbortSignal.timeout(8000),
        });

        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          return jsonResponse(
            {
              fastapiOnline: false,
              error: `Serwer FastAPI zwrócił HTTP ${res.status}${errText ? `: ${errText.slice(0, 180)}` : ''}`,
              checkedAt: new Date().toISOString(),
              swaggerUrl: SWAGGER_URL,
            },
            200,
            corsHeaders
          );
        }

        const data = await res.json();
        return jsonResponse(
          {
            fastapiOnline: true,
            ...data,
            swaggerUrl: SWAGGER_URL,
          },
          200,
          corsHeaders
        );
      } catch (err) {
        return jsonResponse(
          {
            fastapiOnline: false,
            error: err?.name === 'TimeoutError'
              ? 'Przekroczono limit czasu połączenia z serwerem domowym (8 s).'
              : (err?.message || 'Brak połączenia z serwerem domowym FastAPI.'),
            checkedAt: new Date().toISOString(),
            swaggerUrl: SWAGGER_URL,
          },
          200,
          corsHeaders
        );
      }
    }

    if (method === 'POST') {
      try {
        const res = await fetch(`${FASTAPI_BASE_URL}/admin/engine/reload`, {
          method: 'POST',
          headers: { 'X-API-Key': env.MVT_API_KEY || '' },
          signal: AbortSignal.timeout(15000),
        });

        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          return jsonResponse(
            {
              error: `Nie udało się przeładować modeli (HTTP ${res.status})${errText ? `: ${errText.slice(0, 180)}` : ''}`,
            },
            502,
            corsHeaders
          );
        }

        const data = await res.json();
        return jsonResponse(
          {
            success: true,
            ...data,
          },
          200,
          corsHeaders
        );
      } catch (err) {
        return jsonResponse(
          {
            error: err?.name === 'TimeoutError'
              ? 'Przekroczono limit czasu przeładowania modeli na serwerze domowym.'
              : (err?.message || 'Serwer domowy FastAPI jest niedostępny.'),
          },
          502,
          corsHeaders
        );
      }
    }

    return jsonResponse({ error: 'Method not allowed' }, 405, corsHeaders);
  } catch (error) {
    console.error('Admin engine API error:', error);
    return jsonResponse({ error: error.message || 'Błąd serwera' }, 500, corsHeaders);
  }
}

function jsonResponse(payload, status, corsHeaders) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

async function getUserIdFromRequest(request) {
  const authHeader = request.headers.get('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }

  try {
    const token = authHeader.substring(7);
    const payload = JSON.parse(atob(token));
    if (payload.exp < Date.now()) {
      return null;
    }
    return payload.userId;
  } catch {
    return null;
  }
}
