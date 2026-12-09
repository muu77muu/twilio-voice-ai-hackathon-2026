/** Normalises a phone number to E.164-ish form ("+6591234567"). Leaves non-numeric IDs (e.g. "anonymous") as-is. */
export function normalizePhone(raw: string | undefined | null, defaultCountry = "65"): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (/^(anonymous|restricted|unknown|private)$/i.test(trimmed) || trimmed === "") return "anonymous";
  const digits = trimmed.replace(/[^\d+]/g, "");
  if (digits.startsWith("+")) return "+" + digits.slice(1).replace(/\D/g, "");
  if (digits.startsWith("00")) return "+" + digits.slice(2);
  // Local Singapore-style 8-digit numbers.
  if (defaultCountry === "65" && /^[3689]\d{7}$/.test(digits)) return "+65" + digits;
  return "+" + digits;
}

export function isWithheld(phone: string): boolean {
  return phone === "anonymous" || phone === "" || /^\+?(266696687|7378742833|2562533|8656696)$/.test(phone);
}

/** "+6591234567" -> "+65 •••• 4567" */
export function maskPhone(phone: string): string {
  if (isWithheld(phone)) return "withheld";
  if (phone.length <= 6) return phone;
  return `${phone.slice(0, 3)} •••• ${phone.slice(-4)}`;
}

/** Speakable form for TTS: "+6591234567" -> "6 5, 9 1 2 3, 4 5 6 7" style digits. */
export function speakDigits(phone: string): string {
  return phone.replace(/\D/g, "").split("").join(" ");
}

/** Country calling code guess (1-3 digits). Good enough for "is this a foreign number" checks. */
export function sameCountry(phone: string, country: string): boolean {
  if (isWithheld(phone)) return false;
  return phone.startsWith("+" + country);
}
