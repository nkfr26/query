import { defineI18n } from "fumadocs-core/i18n";
import { uiTranslations } from "fumadocs-ui/i18n";

export const i18n = defineI18n({
  languages: ["en", "ja"],
  defaultLanguage: "en",
  hideLocale: "default-locale",
  fallbackLanguage: null,
});

export const translations = i18n
  .translations()
  .extend(uiTranslations())
  .add({
    en: { displayName: "English" },
    ja: {
      displayName: "日本語",
      "Choose a language(language switcher)": "言語を選ぶ",
      "Close Search(search dialog)(aria-label)": "検索を閉じる",
      "Close Sidebar(sidebar)(aria-label)": "サイドバーを閉じる",
      "Collapse Sidebar(sidebar)(aria-label)": "サイドバーを折りたたむ",
      "Copied Anchor Link(heading anchor)(aria-label)": "見出しのリンクをコピーしました",
      "Copied Text(code block)(aria-label)": "コードをコピーしました",
      "Copied Markdown(page actions)": "コピーしました",
      "Copy Anchor Link(heading anchor)(aria-label)": "見出しのリンクをコピー",
      "Copy Markdown(page actions)": "Markdown をコピー",
      "Copy Text(code block)(aria-label)": "コードをコピー",
      "Language(language switcher)": "言語",
      "Next Page(pagination)": "次のページ",
      "No results found(search dialog)": "見つかりませんでした",
      "On this page(table of contents)": "このページの内容",
      "Open Sidebar(sidebar)(aria-label)": "サイドバーを開く",
      "Previous Page(pagination)": "前のページ",
      "Search(search dialog)": "検索",
      "Skip to Content(skip link)": "本文に移動",
      "Toggle Theme(theme switcher)(aria-label)": "テーマを切り替える",
    },
  });

export type Locale = (typeof i18n.languages)[number];

export function parsePath(path: string): { locale: Locale; slugs: string[] } {
  const slugs = path.split("/").filter(Boolean);

  const locale = i18n.languages.find((language) => {
    return language === slugs[0];
  });

  return locale === undefined
    ? { locale: i18n.defaultLanguage, slugs }
    : { locale, slugs: slugs.slice(1) };
}

export function toPath(locale: Locale, path: string) {
  return locale === i18n.defaultLanguage ? path : `/${locale}${path === "/" ? "" : path}`;
}
