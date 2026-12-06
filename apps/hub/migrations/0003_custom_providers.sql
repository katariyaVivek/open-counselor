-- Custom providers: any OpenAI-compatible API, reached at the owner's base URL.
ALTER TABLE api_keys ADD COLUMN base_url TEXT;
