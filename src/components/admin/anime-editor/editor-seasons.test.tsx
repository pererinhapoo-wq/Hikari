import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { publishFilledEpisodesInSeason } from "@/lib/editor-episodes-window";
import type { Season } from "@/lib/types";
import { EditorSeasons } from "./editor-seasons";

function noop() {}
async function noopAsync() {}

describe("EditorSeasons — Botão Publicar todos", () => {
  it("renderiza o botão 'Publicar todos' no cabeçalho da temporada mantendo os controles individuais Rascunho e Publicado", () => {
    const seasons: Season[] = [
      {
        id: "season-1",
        number: 1,
        title: "Temporada 1",
        episodes: Array.from({ length: 12 }, (_, idx) => ({
          id: `ep-${idx + 1}`,
          number: idx + 1,
          title: `Episódio ${idx + 1}`,
          hikariPlayerEpisodeId: `hp_${idx + 1}`,
          published: false,
        })),
      },
    ];

    const htmlBefore = renderToStaticMarkup(
      <EditorSeasons
        animeId="anime-test"
        seasons={seasons}
        onAddSeason={noop}
        onPatchSeason={noop}
        onRemoveSeason={noop}
        onAddEpisode={noop}
        onPatchEpisode={noop}
        onPublishAllEpisodes={(sid) => publishFilledEpisodesInSeason(seasons, sid)}
        onRemoveEpisode={noop}
        onCaptureFrame={noopAsync}
        onUploadVideoToB2={noopAsync}
        uploadingEpisode={null}
        captureStatus={{}}
        outboxOps={[]}
      />,
    );

    assert.match(htmlBefore, /Publicar todos/);
    assert.match(htmlBefore, /data-bulk-publish-season="season-1"/);
    assert.match(htmlBefore, /0 publicados/);
    assert.match(htmlBefore, /Rascunho/);
    assert.match(htmlBefore, /Publicado/);

    const bulkResult = publishFilledEpisodesInSeason(seasons, "season-1");
    assert.equal(bulkResult.changedEpisodeIds.length, 12);

    const htmlAfter = renderToStaticMarkup(
      <EditorSeasons
        animeId="anime-test"
        seasons={bulkResult.seasons}
        onAddSeason={noop}
        onPatchSeason={noop}
        onRemoveSeason={noop}
        onAddEpisode={noop}
        onPatchEpisode={noop}
        onPublishAllEpisodes={(sid) =>
          publishFilledEpisodesInSeason(bulkResult.seasons, sid)
        }
        onRemoveEpisode={noop}
        onCaptureFrame={noopAsync}
        onUploadVideoToB2={noopAsync}
        uploadingEpisode={null}
        captureStatus={{}}
        outboxOps={[]}
      />,
    );

    assert.match(htmlAfter, /12 publicados/);
    assert.match(htmlAfter, /aria-pressed="true"[^>]*>.*Publicado/);
    // Controles individuais continuam presentes para alternância posterior
    assert.match(htmlAfter, /aria-pressed="false"[^>]*>.*Rascunho/);
  });

  it("aplica grade responsiva mobile (grid-cols-1, col-span-1, min-w-0, w-full, box-border) nos campos de episódio mantendo spans sm/lg", () => {
    const seasons: Season[] = [
      {
        id: "season-mobile",
        number: 1,
        title: "Temporada 1",
        episodes: [
          {
            id: "ep-mobile-1",
            number: 1,
            title: "Episódio com título longo para validar responsividade mobile",
            audio: "sub",
            duration: "24 min",
            openingStartSeconds: 5,
            openingEndSeconds: 95,
            videoUrl: "https://cdn.example.com/ep1.mp4",
            published: true,
          },
        ],
      },
    ];

    const html = renderToStaticMarkup(
      <EditorSeasons
        animeId="anime-mobile"
        seasons={seasons}
        onAddSeason={noop}
        onPatchSeason={noop}
        onRemoveSeason={noop}
        onAddEpisode={noop}
        onPatchEpisode={noop}
        onPublishAllEpisodes={(sid) => publishFilledEpisodesInSeason(seasons, sid)}
        onRemoveEpisode={noop}
        onCaptureFrame={noopAsync}
        onUploadVideoToB2={noopAsync}
        uploadingEpisode={null}
        captureStatus={{}}
        outboxOps={[]}
      />,
    );

    // Container da grade do episódio usa grid-cols-1 no mobile e sm:grid-cols-12 no desktop
    assert.match(html, /grid grid-cols-1 gap-3 sm:grid-cols-12 min-w-0/);
    // Preserva spans desktop existentes dos campos de episódio e abertura
    assert.match(html, /col-span-1 min-w-0 w-full max-w-full box-border sm:col-span-2 lg:col-span-1/);
    assert.match(html, /col-span-1 min-w-0 w-full max-w-full box-border sm:col-span-5 lg:col-span-5/);
    assert.match(html, /col-span-1 min-w-0 w-full max-w-full box-border sm:col-span-2 lg:col-span-2/);
    assert.match(html, /col-span-1 min-w-0 w-full max-w-full box-border sm:col-span-2 lg:col-span-3/);
    assert.match(html, /col-span-1 min-w-0 w-full max-w-full box-border sm:col-span-3 lg:col-span-3/);
    // Select e inputs recebem w-full, min-w-0, max-w-full e box-border
    assert.match(html, /aria-label="Áudio do episódio"[^>]*class="[^"]*w-full min-w-0 max-w-full box-border/);
    assert.match(html, /class="[^"]*w-full min-w-0 max-w-full box-border[^"]*"[^>]*placeholder="Ex: O Retorno do Herói"/);
    // Controles preservados
    assert.match(html, /Publicar todos/);
    assert.match(html, /aria-label="Remover episódio"/);
  });
});

