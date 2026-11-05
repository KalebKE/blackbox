import { beforeEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ read: vi.fn(), save: vi.fn() }));
vi.mock('@/lib/deliveries/assessor-settings', async () => ({ ...await vi.importActual('@/lib/deliveries/assessor-settings'), readAssessorSettings: state.read, saveAssessorSettings: state.save }));
import { GET, PUT } from '@/app/api/v1/settings/assessor/route';
import { SettingsError } from '@/lib/deliveries/assessor-settings';
const url = 'http://localhost:4002/api/v1/settings/assessor';
const headers = { host: 'localhost:4002', origin: 'http://localhost:4002', 'sec-fetch-site': 'same-origin', 'x-blackbox-settings': '1', 'content-type': 'application/json' };
beforeEach(() => { state.read.mockReset().mockReturnValue({ provider: 'openrouter', model: 'qwen/model' }); state.save.mockReset().mockReturnValue({ saved: true }); });
describe('localhost assessor editor', () => {
  it('reads and saves settings from the same-origin UI without exposing a telemetry credential', async () => {
    const response = await GET(new Request(url, { headers })); expect(response.status).toBe(200); expect(response.headers.get('cache-control')).toBe('no-store');
    expect((await PUT(new Request(url, { method: 'PUT', headers, body: '{}' }))).status).toBe(200); expect(state.save).toHaveBeenCalledWith({});
  });
  it('rejects cross-origin, remote, forwarded and simple-form writes', async () => {
    for (const patch of [{ origin: 'https://evil.example' }, { 'sec-fetch-site': 'cross-site' }, { host: 'evil.example' }, { 'x-forwarded-host': 'evil.example' }, { 'x-forwarded-for': '203.0.113.5' }, { 'x-blackbox-settings': '' }, { origin: '' }] as Record<string,string>[]) {
      expect((await PUT(new Request(url, { method: 'PUT', headers: { ...headers, ...patch }, body: '{}' }))).status).toBe(403);
    }
    expect((await GET(new Request('https://remote.example/api/v1/settings/assessor', { headers }))).status).toBe(403);
    expect((await PUT(new Request(url, { method: 'PUT', headers: { ...headers, 'content-type': 'text/plain' }, body: '{}' }))).status).toBe(415);
    expect(state.save).not.toHaveBeenCalled();
  });
  it('bounds request size and reports safe validation/conflict errors', async () => {
    expect((await PUT(new Request(url, { method: 'PUT', headers, body: 'x'.repeat(20000) }))).status).toBe(400);
    state.save.mockImplementation(() => { throw new SettingsError('Reload settings.', 409); });
    expect((await PUT(new Request(url, { method: 'PUT', headers, body: '{}' }))).status).toBe(409);
    state.read.mockImplementation(() => { throw new Error('private-key-value'); });
    const response = await GET(new Request(url, { headers })); expect(response.status).toBe(500); expect(await response.text()).not.toContain('private-key-value');
  });
});
