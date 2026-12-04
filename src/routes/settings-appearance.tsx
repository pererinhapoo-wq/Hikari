import {
  createFileRoute,
  Link,
} from "@tanstack/react-router";

import {
  createServerFn,
} from "@tanstack/react-start";

import {
  getCookie,
} from "@tanstack/react-start/server";

import {
  Check,
  Moon,
  Palette,
  Sparkles,
  Sun,
  Type,
} from "lucide-react";

import {
  useEffect,
  useState,
} from "react";

const getAppearanceTheme =
  createServerFn({
    method: "GET",
  }).handler(() => {
    const savedTheme =
      getCookie("hikari-theme");

    if (
      savedTheme === "Claro" ||
      savedTheme === "Escuro"
    ) {
      return savedTheme;
    }

    return "Escuro";
  });

export const Route = createFileRoute(
  "/settings-appearance",
)({
  loader: async () => {
    return getAppearanceTheme();
  },
  component: SettingsAppearance,
});

function getSavedTheme() {
  if (typeof window === "undefined") {
    return "Escuro";
  }

  const match = document.cookie.match(/(?:^|;\s*)hikari-theme=([^;]+)/);
  const savedTheme = match ? decodeURIComponent(match[1]) : null;

  if (
    savedTheme === "Claro" ||
    savedTheme === "Escuro"
  ) {
    return savedTheme;
  }

  return "Escuro";
}

function saveThemeCookie(theme: string) {
  document.cookie =
    `hikari-theme=${theme}; path=/; max-age=31536000; samesite=lax`;
}

function SettingsAppearance() {
  const serverTheme =
    Route.useLoaderData();

  const initialTheme =
    serverTheme || getSavedTheme();

  const [theme, setTheme] =
    useState<string>(initialTheme);

  const [fontSize, setFontSize] =
    useState("Médio");

  const [animations, setAnimations] =
    useState(true);

  useEffect(() => {
    const isLight = theme === "Claro";
    const themeColor = isLight ? "#f7f7f5" : "#08070d";

    if (isLight) {
      document.documentElement.setAttribute("data-theme", "light");
      document.documentElement.style.backgroundColor = "#f7f7f5";
      document.documentElement.style.color = "#171717";
      document.documentElement.style.colorScheme = "light";
      saveThemeCookie("Claro");
    } else {
      document.documentElement.removeAttribute("data-theme");
      document.documentElement.style.backgroundColor = "#08070d";
      document.documentElement.style.color = "#f4f4f1";
      document.documentElement.style.colorScheme = "dark";
      saveThemeCookie("Escuro");
    }

    let meta = document.querySelector(
      'meta[name="theme-color"]',
    ) as HTMLMetaElement | null;
    if (!meta) {
      meta = document.createElement("meta");
      meta.name = "theme-color";
      document.head.appendChild(meta);
    }
    meta.content = themeColor;
  }, [theme]);

  return (
    <div className="min-h-screen pb-20 pt-5">

      <div className="mb-6">
        <Link
          to="/account"
          preload={false}
          className="mb-4 inline-flex items-center text-sm text-muted hover:text-fg"
        >
          ← Voltar ao Perfil
        </Link>

        <div className="flex items-center gap-3">
          <div className="flex size-11 items-center justify-center rounded-xl bg-elevated">
            <Palette className="size-5 text-fg" />
          </div>

          <div>
            <h1 className="text-2xl font-bold text-fg">
              Aparência
            </h1>

            <p className="mt-1 text-sm text-muted">
              Personalize a aparência do Hikari.
            </p>
          </div>
        </div>
      </div>

      <section className="mb-7">
        <h2 className="mb-2 px-1 text-xs font-semibold uppercase tracking-wider text-muted">
          Tema
        </h2>

        <div className="overflow-hidden rounded-xl border border-border bg-bg">

          <button
            type="button"
            onClick={() =>
              setTheme("Escuro")
            }
            className="flex w-full items-center gap-4 border-b border-border px-4 py-4 text-left transition-colors hover:bg-elevated"
          >
            <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-elevated text-muted">
              <Moon className="size-5" />
            </div>

            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-fg">
                Escuro
              </p>

              <p className="mt-1 text-xs leading-5 text-muted">
                Usar o tema escuro no Hikari.
              </p>
            </div>

            {theme === "Escuro" && (
              <Check className="size-5 shrink-0 text-fg" />
            )}
          </button>

          <button
            type="button"
            onClick={() =>
              setTheme("Claro")
            }
            className="flex w-full items-center gap-4 px-4 py-4 text-left transition-colors hover:bg-elevated"
          >
            <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-elevated text-muted">
              <Sun className="size-5" />
            </div>

            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-fg">
                Claro
              </p>

              <p className="mt-1 text-xs leading-5 text-muted">
                Usar o tema claro no Hikari.
              </p>
            </div>

            {theme === "Claro" && (
              <Check className="size-5 shrink-0 text-fg" />
            )}
          </button>

        </div>
      </section>

      <section className="mb-7">
        <h2 className="mb-2 px-1 text-xs font-semibold uppercase tracking-wider text-muted">
          Texto
        </h2>

        <div className="overflow-hidden rounded-xl border border-border bg-bg">

          <button
            type="button"
            onClick={() => {
              const sizes = [
                "Pequeno",
                "Médio",
                "Grande",
              ];

              const current =
                sizes.indexOf(fontSize);

              setFontSize(
                sizes[
                  (current + 1) %
                    sizes.length
                ],
              );
            }}
            className="flex w-full items-center gap-4 px-4 py-4 text-left transition-colors hover:bg-elevated"
          >
            <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-elevated text-muted">
              <Type className="size-5" />
            </div>

            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-fg">
                Tamanho da fonte
              </p>

              <p className="mt-1 text-xs leading-5 text-muted">
                Tamanho atual: {fontSize}
              </p>
            </div>
          </button>

        </div>
      </section>

      <section>
        <h2 className="mb-2 px-1 text-xs font-semibold uppercase tracking-wider text-muted">
          Efeitos
        </h2>

        <div className="overflow-hidden rounded-xl border border-border bg-bg">

          <div className="flex items-center gap-4 px-4 py-4">

            <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-elevated text-muted">
              <Sparkles className="size-5" />
            </div>

            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-fg">
                Animações
              </p>

              <p className="mt-1 text-xs leading-5 text-muted">
                Ativar ou desativar animações da interface.
              </p>
            </div>

            <button
              type="button"
              role="switch"
              aria-checked={animations}
              onClick={() =>
                setAnimations(!animations)
              }
              className={`relative h-6 w-11 shrink-0 rounded-full transition-colors ${
                animations
                  ? "bg-green-500"
                  : "bg-elevated"
              }`}
            >
              <span
                className={`absolute top-1 size-4 rounded-full bg-white transition-all ${
                  animations
                    ? "left-6"
                    : "left-1"
                }`}
              />
            </button>

          </div>

        </div>
      </section>

    </div>
  );
          }
