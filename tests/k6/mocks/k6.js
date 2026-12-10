import { vi } from "vitest";

export class CookieJar {}

export const sleep = vi.fn();
export const check = vi.fn();
export const http = {
  CookieJar,
  post: vi.fn(),
  del: vi.fn(),
  get: vi.fn(),
  batch: vi.fn((requests) =>
    requests.map(([method, url, body, params]) => {
      if (method === "GET") return http.get(url, params);
      if (method === "POST") return http.post(url, body, params);
      if (method === "DELETE") return http.del(url, body, params);
      throw new Error(`Unsupported mock batch method: ${method}`);
    })
  ),
};
export default http;
export const rateMetrics = {};
export class Rate {
  constructor(name) {
    this.name = name;
    this.add = vi.fn();
    rateMetrics[name] = this.add;
  }
}
