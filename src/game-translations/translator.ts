import i18next from '../i18n';

class GameTranslator {
  // Method to translate spell names, item names, etc.
  translateGameContent(originalName: string): string {
    // Try to get translation from the current language's gameContent section
    const gameContentKey = `gameContent.spells.${originalName}`;
    const translated = i18next.t(gameContentKey, { defaultValue: null });

    if (translated && translated !== gameContentKey) {
      return translated;
    }

    // Fallback to original name
    return originalName;
  }

  private cache = new Map<string, string>();

  constructor(private readonly languages?: readonly string[]) {
    if (languages) return;
    i18next.on('languageChanged', () => {
      this.cache.clear();
    });
  }

  /** A fresh world has thousands of literal label hits and misses. Keep the
   * active language order and the same language-scoped cache. Only this
   * synchronous lookup for simple strings can skip the translation parser. */
  forSearch(): GameTranslator {
    const options = i18next.options;
    if (!i18next.isInitialized || !i18next.languages?.length || i18next.language === 'cimode' ||
        options.defaultNS !== 'translation' || options.fallbackNS || options.nsSeparator !== ':' ||
        options.postProcess || options.saveMissing || options.returnDetails) return this;
    const lookup = new GameTranslator(i18next.languages);
    lookup.cache = this.cache;
    return lookup;
  }

  private label(key: string) {
    if (this.languages && this.languages === i18next.languages && !key.includes(':')) {
      for (const locale of this.languages) {
        // getResource also handles flat keys and escaped separators.
        const value = i18next.getResource(locale, 'translation', key);
        if (value === undefined) continue;
        if (typeof value === 'string' && value && !value.includes('{{') && !value.includes('$t(')) return value;
        return i18next.t(key, { defaultValue: null });
      }
      return;
    }
    return i18next.t(key, { defaultValue: null });
  }

  // Generic method for translating any game content type
  translateContent(contentType: string, originalName: string): string {
    const cacheKey = `${contentType}:${originalName}`;
    if (this.cache.has(cacheKey)) {
      return this.cache.get(cacheKey)!;
    }

    // Try to get translation from the current language's gameContent section
    const gameContentKey = `gameContent.${contentType}.${originalName}`;
    const translated = this.label(gameContentKey);

    if (translated && translated !== gameContentKey) {
      this.cache.set(cacheKey, translated);
      return translated;
    }

    // Fallback: check "ui" category
    const uiKey = `gameContent.ui.${originalName}`;
    const uiTranslated = this.label(uiKey);
    if (uiTranslated && uiTranslated !== uiKey) {
      this.cache.set(cacheKey, uiTranslated);
      return uiTranslated;
    }

    // Fallback: check lowercase versions
    const lowerName = originalName.toLowerCase();
    const categories = ['materials', 'items', 'spells', 'bosses', 'structures', 'ui'];
    for (const cat of categories) {
      const catKey = `gameContent.${cat}.${lowerName}`;
      const catTranslated = this.label(catKey);
      if (catTranslated && catTranslated !== catKey) {
        this.cache.set(cacheKey, catTranslated);
        return catTranslated;
      }
    }

    // Fallback to original name
    this.cache.set(cacheKey, originalName);
    return originalName;
  }

  // Specific methods for different content types
  translateSpell(spellName: string): string {
    return this.translateContent('spells', spellName);
  }

  translateItem(itemName: string): string {
    return this.translateContent('items', itemName);
  }

  translateBoss(bossName: string): string {
    return this.translateContent('bosses', bossName);
  }

  translateStructure(structureName: string): string {
    return this.translateContent('structures', structureName);
  }

  translateMaterial(materialId: string): string {
    // If it's a tech name starting with mat_, strip it first (but process-translations.cjs already does this)
    const id = materialId.startsWith('mat_') ? materialId.replace('mat_', '') : materialId;
    return this.translateContent('materials', id);
  }
}

// Export singleton instance
export const gameTranslator = new GameTranslator();
