import { useMemo, useState } from "react";
import { genreLabel } from "@/lib/labels";
import { getCuratedGenreEntries } from "@/lib/genre-catalog-curated";

export interface GenreCatalogItem {
  genre: string;
  label: string;
  covers: string[];
}

interface GenresCatalogViewProps {
  genresCatalog?: GenreCatalogItem[];
  genres?: string[];
  onSelectGenre: (genre: string) => void;
}

function GenreMosaicImage({ src }: { src?: string }) {
  const [failed, setFailed] = useState(false);

  if (!src || failed) {
    return (
      <div
        aria-hidden="true"
        className="h-full w-full bg-gradient-to-br from-[#181426] via-[#100d1a] to-[#0a0811]"
      />
    );
  }

  return (
    <img
      src={src}
      alt=""
      loading="lazy"
      decoding="async"
      className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-105"
      onError={() => setFailed(true)}
    />
  );
}

export function GenresCatalogView({
  genresCatalog,
  genres,
  onSelectGenre,
}: GenresCatalogViewProps) {
  const catalog = useMemo(() => {
    if (genresCatalog && genresCatalog.length > 0) {
      return [...genresCatalog].sort((a, b) =>
        a.label.localeCompare(b.label, "pt-BR"),
      );
    }
    if (genres && genres.length > 0) {
      return [...genres]
        .map((raw) => ({
          genre: raw,
          label: genreLabel(raw),
          covers: getCuratedGenreEntries(raw).map(
            (entry) => entry.fallbackImage,
          ),
        }))
        .sort((a, b) => a.label.localeCompare(b.label, "pt-BR"));
    }
    return [];
  }, [genresCatalog, genres]);

  return (
    <div className="space-y-4 pt-3 pb-24 sm:space-y-6 sm:pt-4 sm:pb-16">
      {/* Cabeçalho editorial compacto da página Gêneros */}
      <header className="relative overflow-hidden rounded-2xl border border-white/10 bg-surface/90 px-5 py-4 sm:px-6 sm:py-5 shadow-[0_4px_24px_rgba(0,0,0,0.5)]">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 overflow-hidden"
        >
          <div className="absolute -top-20 -left-10 h-44 w-60 rounded-full bg-purple-600/12 blur-3xl" />
          <div className="absolute -right-10 -bottom-20 h-40 w-56 rounded-full bg-fuchsia-600/10 blur-3xl" />
        </div>

        <div className="relative z-10 flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-[#c084fc]">
              Catálogo Hikari · {catalog.length}{" "}
              {catalog.length === 1 ? "gênero" : "gêneros"}
            </p>
            <h1 className="mt-1 font-display text-xl font-bold tracking-tight text-fg sm:text-2xl md:text-3xl">
              Explorar por Gêneros
            </h1>
          </div>
        </div>
      </header>

      {/* Grade de Gêneros com Mosaico Premium */}
      {catalog.length === 0 ? (
        <div className="rounded-2xl border border-white/10 bg-surface/70 px-6 py-16 text-center">
          <p className="text-sm text-muted">
            Nenhum gênero disponível no momento.
          </p>
        </div>
      ) : (
        <section aria-label="Gêneros do catálogo">
          <div className="grid grid-cols-2 gap-3 sm:gap-4 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
            {catalog.map(({ genre, label, covers }) => {
              const [imgMain, imgSec1, imgSec2] = covers;

              return (
                <button
                  key={genre}
                  type="button"
                  onClick={() => onSelectGenre(genre)}
                  aria-label={`Explorar gênero ${label}`}
                  className="group relative flex flex-col justify-end overflow-hidden rounded-2xl border border-white/10 bg-[#0e0c18] text-left transition-all duration-300 hover:border-[#a855f7]/50 hover:shadow-[0_8px_32px_rgba(168,85,247,0.22)] hover:scale-[1.02] active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#c084fc] cursor-pointer h-[130px] sm:h-[145px]"
                >
                  {/* Mosaico de 3 Imagens (1 principal esquerda + 2 empilhadas direita) sem escurecimento uniforme */}
                  <div className="absolute inset-0 grid grid-cols-3 gap-0.5">
                    {/* Imagem Principal em Destaque (2 colunas) */}
                    <div className="col-span-2 relative h-full overflow-hidden">
                      <GenreMosaicImage src={imgMain} />
                    </div>

                    {/* Imagens Complementares (1 coluna, 2 linhas empilhadas) */}
                    <div className="col-span-1 grid grid-rows-2 gap-0.5 h-full overflow-hidden">
                      <div className="relative h-full overflow-hidden">
                        <GenreMosaicImage src={imgSec1} />
                      </div>
                      <div className="relative h-full overflow-hidden">
                        <GenreMosaicImage src={imgSec2} />
                      </div>
                    </div>
                  </div>

                  {/* Degradê localizado apenas na base para legibilidade do nome do gênero */}
                  <div
                    aria-hidden="true"
                    className="absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-[#08070d] via-[#08070d]/80 to-transparent pointer-events-none"
                  />

                  {/* Detalhe roxo característico / Iluminação sutil */}
                  <div
                    aria-hidden="true"
                    className="absolute inset-x-0 bottom-0 h-1 bg-gradient-to-r from-purple-500/0 via-purple-500/60 to-purple-500/0 opacity-0 transition-opacity duration-300 group-hover:opacity-100"
                  />

                  {/* Conteúdo do Gênero */}
                  <div className="relative z-10 p-3 sm:p-3.5 flex items-center justify-between gap-2">
                    <span className="font-sans text-[13px] sm:text-[14px] font-semibold tracking-tight text-fg group-hover:text-white transition-colors line-clamp-1">
                      {label}
                    </span>
                    <span
                      aria-hidden="true"
                      className="size-1.5 shrink-0 rounded-full bg-[#c084fc] shadow-[0_0_8px_rgba(168,85,247,0.9)]"
                    />
                  </div>
                </button>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}

export default GenresCatalogView;
