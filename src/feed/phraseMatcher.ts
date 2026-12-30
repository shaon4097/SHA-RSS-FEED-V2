interface PhraseNode {
  readonly children: Map<string, PhraseNode>;
  fail: PhraseNode | null;
  outputs: Set<string>;
}

function node(): PhraseNode {
  return { children: new Map(), fail: null, outputs: new Set() };
}

export function normalizeMedicalText(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function isWordCharacter(value: string): boolean {
  return /[\p{L}\p{N}]/u.test(value);
}

export class MedicalPhraseMatcher {
  private readonly root = node();

  constructor(terms: Iterable<string>) {
    for (const raw of terms) {
      const term = normalizeMedicalText(raw);
      if (!term) continue;
      let current = this.root;
      for (const character of term) {
        let child = current.children.get(character);
        if (!child) {
          child = node();
          current.children.set(character, child);
        }
        current = child;
      }
      current.outputs.add(term);
    }
    this.buildFailureLinks();
  }

  private buildFailureLinks(): void {
    const queue: PhraseNode[] = [];
    for (const child of this.root.children.values()) {
      child.fail = this.root;
      queue.push(child);
    }

    for (let index = 0; index < queue.length; index++) {
      const current = queue[index];
      if (!current) continue;
      for (const [character, child] of current.children) {
        let fallback = current.fail;
        while (fallback && !fallback.children.has(character)) fallback = fallback.fail;
        child.fail = fallback?.children.get(character) ?? this.root;
        for (const output of child.fail.outputs) child.outputs.add(output);
        queue.push(child);
      }
    }
  }

  matches(text: string): Set<string> {
    return new Set(this.countMatches(text).keys());
  }

  /** Return occurrence counts for each normalized phrase, respecting the same word boundaries as matches(). */
  countMatches(text: string): Map<string, number> {
    const normalized = normalizeMedicalText(text);
    const found = new Map<string, number>();
    let current = this.root;

    let index = 0;
    for (const character of normalized) {
      while (current !== this.root && !current.children.has(character)) current = current.fail ?? this.root;
      current = current.children.get(character) ?? this.root;

      for (const term of current.outputs) {
        const start = index - term.length + 1;
        const before = normalized[start - 1] ?? " ";
        const after = normalized[index + 1] ?? " ";
        if (!isWordCharacter(before) && !isWordCharacter(after)) {
          found.set(term, (found.get(term) ?? 0) + 1);
        }
      }
      index++;
    }
    return found;
  }
}
