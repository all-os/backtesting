import json
import os
import urllib.error
import urllib.request


api_key = os.environ.get("OPENROUTER_API_KEY", "").strip()
if not api_key:
    raise SystemExit("Define OPENROUTER_API_KEY en el entorno antes de ejecutar.")

model = os.environ.get("OPENROUTER_MODEL", "deepseek/deepseek-v4.1-flash-1214")
timeout = float(os.environ.get("OPENROUTER_TIMEOUT", "120"))

payload = {
    "model": model,
    "messages": [
        {
            "role": "system",
            "content": "Eres un agente experto en programación Python.",
        },
        {
            "role": "user",
            "content": "Crea una función Python que calcule números primos.",
        },
    ],
}

request = urllib.request.Request(
    "https://openrouter.ai/api/v1/chat/completions",
    data=json.dumps(payload).encode(),
    headers={
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
        "HTTP-Referer": "http://localhost",
        "X-Title": "Backtesting agent test",
    },
    method="POST",
)

try:
    with urllib.request.urlopen(request, timeout=timeout) as response:
        result = json.load(response)
except urllib.error.HTTPError as error:
    details = error.read().decode(errors="replace").strip()
    raise SystemExit(
        f"OpenRouter respondió HTTP {error.code}: {details or error.reason}"
    ) from None
except urllib.error.URLError as error:
    raise SystemExit(f"No se pudo conectar con OpenRouter: {error.reason}") from None

try:
    print(result["choices"][0]["message"]["content"])
except (KeyError, IndexError, TypeError):
    raise SystemExit(f"Respuesta inesperada de OpenRouter: {result}") from None



"""
curl https://openrouter.ai/api/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <OPENROUTER_API_KEY>" \
  -d '{
  "model": "openrouter/free",
  "messages": [
    {
      "role": "user",
      "content": "What is the meaning of life?"
    }
  ]
}'


fetch('https://openrouter.ai/api/v1/chat/completions', {
  method: 'POST',
  headers: {
    Authorization: 'Bearer <OPENROUTER_API_KEY>',
    'HTTP-Referer': '<YOUR_SITE_URL>',
    'X-Title': '<YOUR_SITE_NAME>',
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    model: 'openrouter/free',
    messages: [
      {
        role: 'user',
        content: 'What is the meaning of life?',
      },
    ],
  }),
});
"""
