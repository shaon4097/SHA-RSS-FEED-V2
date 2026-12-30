// SETTINGS: every tunable number and list in one place. Change values here, not in the code.

export const settings = {
  http: {
    timeoutMs: 20_000,
    maxFeedBytes: 5 * 1024 * 1024,
    maxRedirects: 5,
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120 Safari/537.36",
  },
  articleMeta: {
    timeoutMs: 3500,
    maxBytes: 128 * 1024,
    maxArticlesPerRefresh: 5,
    concurrency: 2,
    retryAfterMs: 24 * 60 * 60 * 1000,
    maxTagsPerArticle: 12,
    maxTagLength: 100,
  },
  refresh: {
    maxAttempts: 3,
    retryDelayMs: 1500,
    /** Safety net: one download attempt that has not answered by then counts as a timeout. */
    attemptLimitMs: 60_000,
    /** How long an HTTP request waits for a refresh to finish before answering BUSY. */
    waitForRefreshMs: 5 * 60 * 1000,
    intervalMs: 15 * 60 * 1000,
    maxFeedCandidates: 10,
  },
  server: {
    defaultPort: 3000,
    maxRequestBytes: 100_000,
    requestTimeoutMs: 30_000,
    headersTimeoutMs: 10_000,
    keepAliveTimeoutMs: 5_000,
    articleWindowMonths: 3,
  },
  ranking: {
    maxCandidates: 500,
    bm25: {
      k1: 1.2,
      b: 0.75,
      titleBoost: 3,
      summaryBoost: 2,
      bodyBoost: 1,
      metadataBoost: 1.5,
      saturation: 1,
    },
    relevanceBlend: {
      bm25: 0.70,
      context: 0.20,
      evidence: 0.10,
    },
    contextSignalGroups: [
      ["clinical-care", ["patient", "diagnosis", "treatment", "therapy", "symptom", "procedure", "clinical care"]],
      ["research", ["clinical trial", "study", "research", "cohort"]],
      ["public-health", ["vaccine", "vaccination", "screening", "prevention", "outbreak", "public health"]],
    ] as const,
    evidenceSignalGroups: [
      ["controlled-research", ["randomized controlled trial", "clinical trial", "cohort study", "case-control study"]],
      ["synthesis", ["systematic review", "meta-analysis"]],
      ["practice-guidance", ["clinical guideline", "guideline", "consensus statement", "peer reviewed"]],
    ] as const,
    nonMedicalTopicTerms: [
      "business", "crime", "education", "entertainment", "finance", "marketing",
      "politics", "sports", "technology", "celebrity", "fashion", "film", "music",
    ],
    nonMedicalTopicPenalty: 0.70,
    termWeights: {
      generic: 0.35,
      category: {
        disease: 1.0,
        drug: 0.95,
        procedure: 0.95,
        symptom: 0.85,
        anatomy: 0.75,
        "public-health": 0.70,
        diagnostic: 0.90,
        nutrition: 0.65,
        "clinical-trial": 0.95,
        "medical-research": 0.85,
        "healthcare-technology": 0.85,
        "medical-device": 0.90,
        epidemiology: 0.90,
        "medical-organization": 0.75,
        general: 1.00,
      },
    },
    pageRank: {
      damping: 0.85,
      tolerance: 0.000001,
      maxIterations: 50,
    },
    timeDecayHours: 24,
    normalizedScoreMin: 0.1,
    normalizedScoreMax: 0.99,
    systemPreference: {
      coreJournal: 1,
      institution: 0.85,
      news: 0.6,
      blog: 0.3,
      other: 0.2,
    },
  },
  classification: {
    acceptThreshold: 75,
    reviewThreshold: 50,
  },
  feeds: {
    defaultPriority: 100,
    defaultTopic: "general",
    defaultChain: "full",
    discovery: {
      maxSitesPerRound: 12,
      maxCandidatesPerSite: 5,
    },
  },
  terminology: {
    meshSyncIntervalMs: 30 * 24 * 60 * 60 * 1000,
    snomedSyncIntervalMs: 30 * 24 * 60 * 60 * 1000,
    snomedMinimumMappings: 10,
    icd11Release: "2026-01",
    icdMappingSyncIntervalMs: 30 * 24 * 60 * 60 * 1000,
    icdMappingsPerRound: 25,
    icdRequestIntervalMs: 250,
    meshRetryAfterMs: 24 * 60 * 60 * 1000,
    meshPageSize: 1000,
    meshMaxPages: 100,
    meshMinimumTerms: 10_000,
    meshRequestIntervalMs: 250,
    requestTimeoutMs: 20_000,
    maxResponseBytes: 2 * 1024 * 1024,
  },
  parser: {
    /** Root tag -> feed format. */
    formats: { rss: "rss", feed: "atom", rdf: "rss1" } as const,
    /** Tags that start a feed item. */
    itemTags: ["item", "entry"],
  },
};
