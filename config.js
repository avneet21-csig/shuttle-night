/* The two values from your Supabase project. Both are meant to be public: the database rules protect the data.
   Never put a secret key (sb_secret_...) or the database password here. */
window.SHUTTLE_CONFIG = {
  supabaseUrl: "https://fnmsmkaegxayjopuqydv.supabase.co",        // Settings > Data API > Project URL, like https://abcdefgh.supabase.co
  supabaseKey: "sb_publishable_YewWSY8-1e1G5MlLTa3zTQ_3LZsVGa4",        // Settings > API Keys > Publishable key, starts with sb_publishable_
  emailResets: false      // set true only after adding your own SMTP sender (README, "Password resets")
};
