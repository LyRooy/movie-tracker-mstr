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
      let body = {};
      try {
        body = await request.json();
      } catch {
        body = {};
      }
      const action = body?.action || 'reload';

      if (action === 'list_active_users') {
        const rows = await env.db.prepare(`
          SELECT u.id, u.nickname
          FROM users u
          WHERE EXISTS (SELECT 1 FROM reviews r WHERE r.user_id = u.id)
             OR EXISTS (SELECT 1 FROM watched w WHERE w.user_id = u.id AND IFNULL(w.status, 'watched') != 'dropped')
             OR EXISTS (SELECT 1 FROM user_onboarding_movies o WHERE o.user_id = u.id)
          ORDER BY u.id ASC
        `).all();
        return jsonResponse(
          {
            success: true,
            users: rows?.results || [],
          },
          200,
          corsHeaders
        );
      }

      if (action === 'recalculate_user') {
        const userId = parseInt(body?.userId, 10);
        if (!Number.isInteger(userId) || userId <= 0) {
          return jsonResponse({ error: 'Wymagany poprawny parametr userId.' }, 400, corsHeaders);
        }

        try {
          const res = await fetch(`${FASTAPI_BASE_URL}/movies/user/${userId}/recommendations/force-recalculate`, {
            method: 'POST',
            headers: { 'X-API-Key': env.MVT_API_KEY || '' },
            signal: AbortSignal.timeout(60000),
          });

          if (!res.ok) {
            const errText = await res.text().catch(() => '');
            return jsonResponse(
              {
                error: `Nie udało się przeliczyć użytkownika ID ${userId} (HTTP ${res.status})${errText ? `: ${errText.slice(0, 180)}` : ''}`,
              },
              502,
              corsHeaders
            );
          }

          const data = await res.json();
          const counts = {
            cf: (data.collaborative?.data || []).length,
            cb: (data.content_based?.data || []).length,
            llm: (data.llm_querec?.data || []).length,
            hybrid: (data.hybrid_querec?.data || []).length,
          };
          return jsonResponse(
            {
              success: true,
              userId,
              status: data.status || 'success',
              counts,
            },
            200,
            corsHeaders
          );
        } catch (err) {
          return jsonResponse(
            {
              error: err?.name === 'TimeoutError'
                ? `Przekroczono limit czasu przeliczania dla użytkownika ID ${userId} (60 s).`
                : (err?.message || 'Serwer domowy FastAPI jest niedostępny.'),
            },
            502,
            corsHeaders
          );
        }
      }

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
