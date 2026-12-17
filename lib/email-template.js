const escapeHtml = value => String(value).replace(/[&<>"']/g, ch => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[ch]));

export function renderEmailContent({ subject, html = "", text = "", variables = {} }) {
  if (!variables || typeof variables !== "object" || Array.isArray(variables)) {
    throw new Error("variables must be a JSON object.");
  }
  const entries = Object.entries(variables);
  if (entries.length > 30) throw new Error("A maximum of 30 template variables is allowed.");

  const values = new Map();
  for (const [key, value] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key)) throw new Error("Invalid template variable name: " + key);
    if (!["string", "number", "boolean"].includes(typeof value) || value === null) {
      throw new Error("Template variables must be strings, numbers, or booleans.");
    }
    const rendered = String(value);
    if (rendered.length > 5000) throw new Error("Template variable " + key + " exceeds 5,000 characters.");
    values.set(key, rendered);
  }

  const replace = (source, escape) => String(source || "").replace(/{{\s*([A-Za-z_][A-Za-z0-9_]*)\s*}}/g, (_match, key) => {
    if (!values.has(key)) throw new Error("Missing template variable: " + key);
    const value = values.get(key);
    return escape ? escapeHtml(value) : value;
  });

  const rendered = {
    subject: replace(subject, false),
    html: replace(html, true),
    text: replace(text, false)
  };
  if (/\r|\n/.test(rendered.subject)) throw new Error("Rendered subject cannot contain line breaks.");
  if (/{{\s*[A-Za-z_][A-Za-z0-9_]*\s*}}/.test(rendered.subject + rendered.html + rendered.text)) {
    throw new Error("Template contains an unresolved variable.");
  }
  return rendered;
}
