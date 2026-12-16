import pg from 'pg';

const { Pool } = pg;
const pool = new Pool({
  connectionString: process.env.DATABASE_URL || process.env.DATABASE_URL_UNPOOLED || 'postgres://postgres:postgres@localhost:5432/postgres',
});

async function run() {
  try {
    console.log('=== INVESTIGAÇÃO PROFUNDA DE ANILIST-14075 / KITSU-7078 ===');
    console.log('DATABASE_URL present:', !!process.env.DATABASE_URL);

    const targetIds = ['anilist-14075', 'kitsu-7078', '14075', '7078'];

    // 1. catalog_anime
    const animeRes = await pool.query(
      `SELECT * FROM "catalog_anime" WHERE id = ANY($1::text[]) OR "anilistId" = ANY($2::int[]) OR "kitsuId" = ANY($2::int[])`,
      [targetIds, [14075, 7078]]
    );
    console.log(`\n--- catalog_anime (${animeRes.rows.length} rows) ---`);
    for (const row of animeRes.rows) {
      console.log(JSON.stringify(row, null, 2));
    }

    // Get all matched anime internal IDs
    const internalIds = animeRes.rows.map(r => r.id);
    console.log('Internal IDs found:', internalIds);

    for (const id of internalIds) {
      console.log(`\n=================== DETALHES PARA ID: ${id} ===================`);

      // Seasons
      const seasonsRes = await pool.query(
        `SELECT id, "animeId", number, title FROM "catalog_season" WHERE "animeId" = $1`,
        [id]
      );
      console.log(`Temporadas (${seasonsRes.rows.length}):`, seasonsRes.rows);

      // Episodes
      const epsRes = await pool.query(
        `SELECT id, "animeId", "seasonId", episode FROM "catalog_episode" WHERE "animeId" = $1`,
        [id]
      );
      console.log(`Episódios (${epsRes.rows.length}):`, epsRes.rows.map(e => ({ id: e.id, episode: e.episode, seasonId: e.seasonId })));

      // anime_alias
      try {
        const aliasRes = await pool.query(
          `SELECT * FROM "anime_alias" WHERE "animeId" = $1`,
          [id]
        );
        console.log(`anime_alias (${aliasRes.rows.length}):`, aliasRes.rows);
      } catch (e) {
        console.log(`anime_alias table not found or error:`, e.message);
      }

      // catalog_anime_id_alias
      try {
        const idAliasRes = await pool.query(
          `SELECT * FROM "catalog_anime_id_alias" WHERE "animeId" = $1 OR "aliasId" = $1`,
          [id]
        );
        console.log(`catalog_anime_id_alias (${idAliasRes.rows.length}):`, idAliasRes.rows);
      } catch (e) {
        console.log(`catalog_anime_id_alias table not found or error:`, e.message);
      }

      // User dependencies: favorites, progress, comments, etc.
      const tablesToCheck = [
        'user_favorites',
        'user_progress',
        'progress',
        'comments',
        'user_lists',
        'catalog_airing_schedule'
      ];

      for (const tbl of tablesToCheck) {
        try {
          const checkRes = await pool.query(
            `SELECT COUNT(*) as count FROM "${tbl}" WHERE "animeId" = $1 OR "catalogId" = $1`,
            [id]
          );
          console.log(`Dependência em "${tbl}": ${checkRes.rows[0]?.count || 0} registros`);
        } catch (e) {
          // Table might not exist or column might differ
        }
      }
    }

  } catch (err) {
    console.error('Error during deep investigation:', err);
  } finally {
    await pool.end();
  }
}

run();
