export interface ParsedSearchQuery {
  raw: string;
  isEmpty: boolean;
  isRegex: boolean;
  regex: RegExp | null;
  positiveTerms: string[];
  negativeTerms: string[];
}

export function parseSearchQuery(rawQuery?: string | null): ParsedSearchQuery {
  if (!rawQuery || typeof rawQuery !== "string") {
    return {
      raw: "",
      isEmpty: true,
      isRegex: false,
      regex: null,
      positiveTerms: [],
      negativeTerms: [],
    };
  }

  const trimmed = rawQuery.trim();
  if (!trimmed) {
    return {
      raw: "",
      isEmpty: true,
      isRegex: false,
      regex: null,
      positiveTerms: [],
      negativeTerms: [],
    };
  }

  if (trimmed.startsWith("/") && trimmed.length > 1) {
    const lastSlash = trimmed.lastIndexOf("/");
    if (lastSlash > 0) {
      const pattern = trimmed.slice(1, lastSlash);
      const flags = trimmed.slice(lastSlash + 1);
      if (/^[gimsuy]*$/.test(flags)) {
        try {
          const effectiveFlags = flags.includes("i") ? flags : `${flags}i`;
          const regex = new RegExp(pattern, effectiveFlags);
          return {
            raw: trimmed,
            isEmpty: false,
            isRegex: true,
            regex,
            positiveTerms: [],
            negativeTerms: [],
          };
        } catch {
          // Fall through to token parsing on invalid regex
        }
      }
    }
  }

  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const positiveTerms: string[] = [];
  const negativeTerms: string[] = [];

  for (const token of tokens) {
    if ((token.startsWith("!") || token.startsWith("-")) && token.length > 1) {
      negativeTerms.push(token.slice(1).toLowerCase());
    } else if (token !== "!" && token !== "-") {
      positiveTerms.push(token.toLowerCase());
    }
  }

  return {
    raw: trimmed,
    isEmpty: positiveTerms.length === 0 && negativeTerms.length === 0,
    isRegex: false,
    regex: null,
    positiveTerms,
    negativeTerms,
  };
}

export function matchesSearch(
  target: string | { name?: string; id?: string; value?: string },
  parsedQuery: ParsedSearchQuery
): boolean {
  if (!parsedQuery || parsedQuery.isEmpty) return true;

  const fields: string[] =
    typeof target === "string"
      ? [target]
      : [target.name, target.id, target.value].filter((v): v is string => Boolean(v));

  if (fields.length === 0) return false;

  if (parsedQuery.isRegex && parsedQuery.regex) {
    return fields.some((f) => {
      parsedQuery.regex!.lastIndex = 0;
      return parsedQuery.regex!.test(f);
    });
  }

  const lowerFields = fields.map((f) => f.toLowerCase());

  for (const neg of parsedQuery.negativeTerms) {
    if (lowerFields.some((f) => f.includes(neg))) {
      return false;
    }
  }

  for (const pos of parsedQuery.positiveTerms) {
    if (!lowerFields.some((f) => f.includes(pos))) {
      return false;
    }
  }

  return true;
}
