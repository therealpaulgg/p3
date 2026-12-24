// Tests started inside a Herdr terminal would otherwise launch real Pi sessions in the user's live Herdr.
for (const name of Object.keys(process.env)) {
  if (/^(HC|HERDR|PI)_/.test(name)) delete process.env[name];
}
