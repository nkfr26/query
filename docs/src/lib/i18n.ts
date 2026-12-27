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
      "Back to Home(404 not found page)": "ホームに戻る",
      "Choose a language(language switcher)": "言語を選ぶ",
      "Close Sidebar(aria-label)": "サイドバーを閉じる",
      "Collapse Sidebar(sidebar)(aria-label)": "サイドバーを折りたたむ",
      "Copied Anchor Link(heading anchor)(aria-label)": "見出しのリンクをコピーしました",
      "Copied Text(code block)(aria-label)": "コードをコピーしました",
      "Copied Markdown(page actions)": "コピーしました",
      "Copy Anchor Link(heading anchor)(aria-label)": "見出しのリンクをコピー",
      "Copy Markdown(page actions)": "Markdown をコピー",
      "Copy Text(code block)(aria-label)": "コードをコピー",
      "Language(language switcher)": "言語",
      "Next Page(pagination)": "次のページ",
      "On this page(table of contents)": "このページの内容",
      "Open Sidebar(aria-label)": "サイドバーを開く",
      "Page Not Found(404 not found page)": "ページが見つかりません",
      "Previous Page(pagination)": "前のページ",
      "Skip to Content(skip link)": "本文に移動",
      "The page you are looking for might have been removed, had its name changed, or is temporarily unavailable.(404 not found page)":
        "削除されたか、名前が変わったか、一時的に表示できない可能性があります。",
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
