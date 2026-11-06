import { vertexUrl } from './copy.js';
import { mintServiceAccountToken } from './vertexAuth.js';

export async function testGeminiConnection(apiKey, fetchImpl = fetch) {
  if (!apiKey) return { ok: false, connected: false, error: 'No Gemini API key is set.' };
  let response;
  try {
    response = await fetchImpl('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1', {
      headers: { 'x-goog-api-key': apiKey },
      signal: AbortSignal.timeout(12000),
    });
  } catch {
    return { ok: false, connected: false, error: 'Could not reach Gemini.' };
  }
  if (!response.ok) {
    return { ok: false, connected: false, error: `Gemini rejected the key (HTTP ${response.status}).` };
  }
  return { ok: true, connected: true, detail: 'Gemini accepted the key.' };
}

export async function testVertexConnection(vertex, fetchImpl = fetch) {
  if (!vertex) return { ok: false, connected: false, error: 'Vertex is not configured.' };
  if (vertex.credentials) {
    try {
      await mintServiceAccountToken(vertex.credentials, fetchImpl);
    } catch (error) {
      return { ok: false, connected: false, mode: 'service_account', error: error.message };
    }
    return {
      ok: true,
      connected: true,
      mode: 'service_account',
      email: vertex.credentials.client_email,
      project: vertex.project,
      location: vertex.location,
      detail: `Service account ${vertex.credentials.client_email} received a token for ${vertex.project}.`,
    };
  }
  let response;
  try {
    const url = vertexUrl({
      project: vertex.project,
      location: vertex.location || 'us-central1',
      model: 'gemini-2.5-flash',
    }).replace(':generateContent', '');
    response = await fetchImpl(url, {
      method: 'GET',
      headers: { 'x-goog-api-key': vertex.apiKey },
      signal: AbortSignal.timeout(12000),
    });
  } catch {
    return { ok: false, connected: false, mode: 'api_key', error: 'Could not reach Vertex.' };
  }
  if (response.status === 404 || response.ok) {
    return {
      ok: true,
      connected: true,
      mode: 'api_key',
      project: vertex.project,
      detail: `Vertex answered for project ${vertex.project}.`,
    };
  }
  if (response.status === 401 || response.status === 403) {
    return { ok: false, connected: false, mode: 'api_key', error: `Vertex rejected the API key (HTTP ${response.status}).` };
  }
  return { ok: false, connected: false, mode: 'api_key', error: `Vertex check failed (HTTP ${response.status}).` };
}
