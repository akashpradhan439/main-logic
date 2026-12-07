export const config = {
  jwtSecret: process.env.JWT_SECRET || "dev-secret",
  dbHost: process.env.DB_HOST || "localhost",
  dbPort: parseInt(process.env.DB_PORT || "5432", 10),
  dbName: process.env.DB_NAME || "main_logic_db",
  dbUser: process.env.DB_USER || "root_user",
  dbPassword: process.env.DB_PASSWORD || "",
  rabbitUrl: process.env.RABBITMQ_URL || process.env.AMQP_URL || "amqp://localhost",
  rabbitExchange: process.env.RABBITMQ_EXCHANGE || "app.events",
  locationUpdatedRoutingKey: "location.updated",
  notificationRoutingKey: "notification.hex_overlap",
  locationUpdatedQueue: "location-updated-worker",
  pushNotificationsQueue: "push-notifications",
  messagingRoutingKey: "messaging.new",
  messagingQueue: "messaging-offline-push",
  apnsKeyPath: process.env.APNS_KEY_PATH || "",
  apnsKeyId: process.env.APNS_KEY_ID || "",
  apnsTeamId: process.env.APNS_TEAM_ID || "",
  apnsBundleId: process.env.APNS_BUNDLE_ID || "",
  apnsProduction: process.env.NODE_ENV === "production",
  redisUrl: process.env.REDIS_URL || "redis://localhost:6379",
  qrEncryptionKey: process.env.QR_ENCRYPTION_KEY || "",
  foursquareApiKey: process.env.FOURSQUARE_API_KEY || "",
  // Modular LLM / Inference configuration (OpenAI-compatible: Google Gemini, OpenAI, Groq, Ollama, Azure, etc.)
  llmBaseUrl:
    process.env.LLM_BASE_URL ||
    process.env.AI_BASE_URL ||
    (process.env.GEMINI_API_KEY || process.env.GOOGLE_AI_KEY
      ? "https://generativelanguage.googleapis.com/v1beta/openai/"
      : process.env.AZURE_OPENAI_ENDPOINT || "https://generativelanguage.googleapis.com/v1beta/openai/"),
  llmApiKey:
    process.env.LLM_API_KEY ||
    process.env.AI_API_KEY ||
    process.env.GEMINI_API_KEY ||
    process.env.GOOGLE_AI_KEY ||
    process.env.AZURE_OPENAI_API_KEY ||
    "",
  llmRoutingModel:
    process.env.LLM_ROUTING_MODEL,
  llmModel:
    process.env.LLM_MODEL ||
    process.env.AI_MODEL ||
    process.env.GEMINI_MODEL ||
    process.env.GOOGLE_AI_MODEL ||
    (process.env.GEMINI_API_KEY || process.env.GOOGLE_AI_KEY
      ? "gemini-2.0-flash"
      : process.env.AZURE_OPENAI_DEPLOYMENT ||
        (process.env.AZURE_OPENAI_ENDPOINT || process.env.AZURE_OPENAI_API_KEY
          ? "gpt-4o"
          : "gemini-2.0-flash")),

  // Legacy Azure aliases for backwards compatibility
  get azureOpenAIEndpoint(): string {
    return this.llmBaseUrl;
  },
  get azureOpenAIKey(): string {
    return this.llmApiKey;
  },
  get azureOpenAIDeployment(): string {
    return this.llmModel;
  },
  azureContentSafetyEndpoint: process.env.AZURE_CONTENT_SAFETY_ENDPOINT || "",
  azureContentSafetyKey: process.env.AZURE_CONTENT_SAFETY_KEY || "",
  n8nMeetupWebhookUrl: process.env.N8N_MEETUP_WEBHOOK_URL || "",
  n8nMeetupSuggestionsWebhookUrl: process.env.N8N_MEETUP_SUGGESTIONS_WEBHOOK_URL || "",
  n8nEventsScraperWebhookUrl: process.env.N8N_EVENTS_SCRAPER_WEBHOOK_URL || "",
  n8nWebhookSecret: process.env.N8N_WEBHOOK_SECRET || "",
  skipRabbitMQ: process.env.SKIP_RABBITMQ === "true",
  skipRedis: process.env.SKIP_REDIS === "true",
  passwordPepper: process.env.PASSWORD_PEPPER || "default_pepper_if_not_set",
  twilioAccountSid: process.env.TWILIO_ACCOUNT_SID || "",
  twilioAuthToken: process.env.TWILIO_AUTH_TOKEN || "",
  twilioVerifyServiceSid: process.env.TWILIO_VERIFY_SERVICE_SID || "",
  svrMaxGuesses: parseInt(process.env.SVR_MAX_GUESSES || "10", 10),
  svrMaxBlobSize: parseInt(process.env.SVR_MAX_BLOB_SIZE || "1048576", 10),
  svrEnabled: process.env.SVR_ENABLED !== "false",
};
