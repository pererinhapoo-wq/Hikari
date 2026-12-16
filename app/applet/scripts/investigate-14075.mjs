import pg from 'pg';

const { Pool } = pg;
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

async function run() {
  try {
    console.log('[investigation] Querying candidates: anilistId = 14075 or kitsuId/id related to 7078 / 14075...');
    
    const query = `
      SELECT 
        id,
        "anilistId",
        "malId",
        "kitsuId",
        title,
        english,
        romaji,
        native,
        synonyms,
        format,
        year,
        dub,
        "showInRecent",
        archived_at,
        duplicate_of_id
      FROM "catalog_anime"
      WHERE "anilistId" = 14075 
         OR "id" = 'kitsu-7078' 
         OR "kitsuId" = '7078'
         OR "id" = '14075'
         OR "anilistId":text = '14075'
         OR title ILIKE '%Tempest%'
         OR synonyms::text ILIKE '%Tempest%';
    `;
    
    const res = await pool.query(query);
    console.log(`[investigation] Found ${res.rows.length} records in catalog_anime:`);
    
    for (const row of res.rows) {
      console.log('--------------------------------------------------');
      console.log(`ID interno: ${row.id}`);
      console.log(`anilistId: ${row.anilistId}`);
      console.log(`malId: ${row.malId}`);
      console.log(`kitsuId: ${row.kitsuId}`);
      console.log(`Título principal: ${row.title}`);
      console.log(`Títulos alternativos (english: ${row.english}, romaji: ${row.romaji}, native: ${row.native}, synonyms: ${JSON.stringify(row.synonyms)})`);
      console.log(`Formato: ${row.format}, Ano: ${row.year}`);
      console.log(`Dublado/Legendado (dub flag): ${row.dub}`);
      console.log(`archived_at: ${row.archived_at}`);
      console.log(`duplicate_of_id: ${row.duplicate_of_id}`);

      // Query seasons count
      const seasonsRes = await pool.query(
        'SELECT COUNT(*) as count FROM "catalog_season" WHERE "animeId" = $1',
        [row.id]
      );
      const seasonsCount = seasonsRes.rows[0]?.count || 0;
      console.log(`Quantidade de temporadas (catalog_season): ${seasonsCount}`);

      // Query episodes count
      const episodesRes = await pool.query(
        'SELECT COUNT(*) as count FROM "catalog_episode" WHERE "animeId" = $1',
        [row.id]
      );
      const episodesCount = episodesRes.rows[0]?.count || 0;
      console.log(`Quantidade de episódios (catalog_episode): ${episodesCount}`);

      // Query aliases
      try {
        const aliasRes = await pool.query(
          'SELECT alias FROM "anime_alias" WHERE "animeId" = $1',
          [row.id]
        );
        console.log(`Aliases (anime_alias): ${JSON.stringify(aliasRes.rows.map(r => r.alias))}`);
      } catch (e) {
        console.log(`Aliases (anime_alias): table not queried or empty`);
      }
    }
  } catch (err) {
    console.error('[investigation] Error:', err);
  } finally {
    await pool.end();
  }
}

run();
