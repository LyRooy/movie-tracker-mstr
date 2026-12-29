// Endpoint API do pobierania pełnej listy filmów i seriali zaakceptowanego znajomego
export async function onRequest(context) {
  const { request, env, params } = context;
  const method = request.method;

  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  };

  if (method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  if (method !== 'GET') {
    return new Response('Method not allowed', {
      status: 405,
      headers: corsHeaders,
    });
  }

  try {
    const userId = await getUserIdFromRequest(request);
    if (!userId) {
      return new Response(JSON.stringify({ error: 'Authentication required' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const rawTargetId = String(params.id || '').trim();
    const targetUserId = /^\d+$/.test(rawTargetId) ? Number(rawTargetId) : NaN;
    if (!Number.isInteger(targetUserId) || targetUserId <= 0) {
      return new Response(JSON.stringify({ error: 'Nieprawidłowe ID użytkownika' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const targetUser = await env.db.prepare(`
      SELECT id FROM users WHERE id = ?
    `).bind(targetUserId).first();

    if (!targetUser) {
      return new Response(JSON.stringify({ error: 'User not found' }), {
        status: 404,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Dostęp tylko dla właściciela listy lub zaakceptowanego znajomego
    if (Number(userId) !== targetUserId) {
      const accepted = await env.db.prepare(`
        SELECT id FROM friends
        WHERE ((user1_id = ? AND user2_id = ?) OR (user1_id = ? AND user2_id = ?))
          AND status = 'accepted'
        LIMIT 1
      `).bind(userId, targetUserId, targetUserId, userId).first();

      if (!accepted) {
        return new Response(JSON.stringify({ error: 'Lista jest dostępna tylko dla zaakceptowanych znajomych' }), {
          status: 403,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    const result = await env.db.prepare(`
      SELECT
        m.id,
        m.title,
        m.media_type AS type,
        m.release_date,
        strftime('%Y', m.release_date) AS year,
        m.genre,
        m.genres,
        m.poster_url,
        m.poster_path,
        m.description,
        m.duration,
        m.vote_average,
        COALESCE(m.total_seasons, 1) AS total_seasons,
        COALESCE(m.total_episodes, 1) AS total_episodes,
        COALESCE(w.status, 'watched') AS status,
        w.id AS watched_id,
        w.watched_date,
        MAX(COALESCE(w.created_at, ''), COALESCE(r.updated_at, ''), COALESCE(r.created_at, ''), COALESCE(w.watched_date, '')) AS last_activity_at,
        r.rating,
        r.content AS review,
        r.created_at AS review_created_at
      FROM movies m
      LEFT JOIN watched w ON w.movie_id = m.id AND w.user_id = ?
      LEFT JOIN reviews r ON r.movie_id = m.id AND r.user_id = ?
      WHERE (w.id IS NOT NULL OR r.id IS NOT NULL)
      ORDER BY last_activity_at DESC, COALESCE(w.id, 0) DESC, COALESCE(r.id, 0) DESC
    `).bind(targetUserId, targetUserId).all();

    const rows = result?.results || [];
    const hasSeries = rows.some(row => row.type === 'series');
    const watchedEpisodesMap = new Map();

    if (hasSeries) {
      try {
        const epRes = await env.db.prepare(`
          SELECT s.series_id, COUNT(*) AS watched_episodes
          FROM user_episodes_watched uew
          JOIN episodes e ON uew.episode_id = e.id
          JOIN seasons s ON e.season_id = s.id
          WHERE uew.user_id = ?
          GROUP BY s.series_id
        `).bind(targetUserId).all();
        for (const epRow of (epRes?.results || [])) {
          watchedEpisodesMap.set(Number(epRow.series_id), Number(epRow.watched_episodes) || 0);
        }
      } catch (e) {
        console.warn('Could not load watched episodes map for friend list:', e);
      }
    }

    const emptyCounts = () => ({ all: 0, watched: 0, watching: 0, planning: 0, dropped: 0 });
    const counts = emptyCounts();
    const countsByType = {
      movie: emptyCounts(),
      series: emptyCounts(),
    };

    const items = rows.map(row => {
      const status = row.status || 'watched';
      const typeKey = row.type === 'series' ? 'series' : 'movie';
      counts.all += 1;
      countsByType[typeKey].all += 1;
      if (status === 'watched' || status === 'watching' || status === 'planning' || status === 'dropped') {
        counts[status] += 1;
        countsByType[typeKey][status] += 1;
      }

      const posterUrl = normalizePosterUrl(row.poster_url, row.poster_path);
      const totalSeasons = row.type === 'series' ? (Number(row.total_seasons) || 1) : null;
      const totalEpisodes = row.type === 'series' ? (Number(row.total_episodes) || 0) : null;
      const watchedEpisodes = row.type === 'series' ? (watchedEpisodesMap.get(Number(row.id)) || 0) : 0;

      return {
        id: row.id,
        title: row.title,
        type: row.type,
        release_date: row.release_date,
        year: row.year,
        genre: normalizeGenre(row.genre || row.genres || ''),
        poster_url: posterUrl,
        poster: posterUrl,
        poster_path: row.poster_path || null,
        description: row.description || '',
        duration: row.duration || null,
        vote_average: row.vote_average ?? null,
        total_seasons: totalSeasons,
        total_episodes: totalEpisodes,
        watched_episodes: watchedEpisodes,
        status,
        watched_id: row.watched_id || 0,
        watched_date: row.watched_date || row.review_created_at || null,
        last_activity_at: row.last_activity_at || row.watched_date || row.review_created_at || null,
        rating: row.rating ? Number(row.rating) : 0,
        review: row.review || '',
        review_created_at: row.review_created_at || null,
      };
    });

    return new Response(JSON.stringify({
      userId: targetUserId,
      counts,
      countsByType,
      items,
    }), {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
      },
    });
  } catch (error) {
    console.error('Error fetching friend movies:', error);
    return new Response(JSON.stringify({
      error: error.message,
      stack: error.stack,
    }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
}

function normalizePosterUrl(posterUrl, posterPath) {
  if (posterUrl && typeof posterUrl === 'string' && posterUrl.trim() !== '') {
    const trimmed = posterUrl.trim();
    return trimmed.startsWith('http://') ? trimmed.replace('http://', 'https://') : trimmed;
  }
  if (posterPath && typeof posterPath === 'string' && posterPath.trim() !== '') {
    const p = posterPath.trim();
    return `https://image.tmdb.org/t/p/w200${p.startsWith('/') ? p : '/' + p}`;
  }
  return null;
}

function normalizeGenre(genre) {
  if (!genre || typeof genre !== 'string') return '';
  return genre
    .split(/[,;|]+/)
    .map(s => s.trim().replace(/_/g, ' '))
    .map(s => {
      const key = s.toLowerCase();
      if (key === 'science fiction' || key === 'science_fiction' || key === 'science-fiction') return 'Sci-Fi';
      if (key === 'drama' || key === 'dramat') return 'Dramat';
      return s;
    })
    .filter(Boolean)
    .join(', ');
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
