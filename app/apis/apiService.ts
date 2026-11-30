import axios, { AxiosRequestConfig, Method } from "axios";
import { BACKEND_URL } from "../constants/URL";
import { getCookie } from "../utils/getCookie";

interface ApiServiceParams {
  endpoint: string;
  method?: Method;
  data?: unknown;
  params?: unknown;
  token?: string;
  headers?: Record<string, string>;
  customUrl?: string;
  removeToken?: boolean;
  signal?: AbortSignal;
}

export const apiService = async <T = unknown>({
  endpoint,
  method = "GET",
  data,
  params,
  token: _token,
  headers = {},
  customUrl,
  removeToken = false,
  signal,
}: ApiServiceParams): Promise<
  { response: T } | { success: false; error: true; [key: string]: unknown }
> => {
  try {
    let token: string | null = null;
    if (typeof window !== "undefined") {
      token = getCookie("token");
    }

    const baseUrl = customUrl ? customUrl : BACKEND_URL;
    // The ngrok header is only needed for ngrok dev tunnels. Sent to the real backend it is a
    // non-standard header, which forces a CORS preflight (an extra slow round trip) on every call.
    const requestHeaders: Record<string, string> = {
      ...(baseUrl.includes("ngrok") ? { "ngrok-skip-browser-warning": "true" } : {}),
      ...headers,
    };

    if (!removeToken && (token || _token)) {
      requestHeaders.Authorization = `Bearer ${_token || token}`;
    }

    const requestObj: AxiosRequestConfig = {
      url: `${baseUrl}/${endpoint}`,
      method,
      params,
      data,
      headers: requestHeaders,
    };

    if (signal) {
      requestObj.signal = signal;
    }

    const { data: res } = await axios.request<T>(requestObj);
    return { response: res };
  } catch (error) {
    console.error(error, "backend endpoint error");
    if (!removeToken) await signOutIfLoginRejected(error);
    return { success: false, error: true, ...(error || {}) };
  }
};

// The backend answers 403 "Invalid or expired token" when a saved login is no longer valid
// (it expired, or the signing key was changed). Without this the customer stays "logged in"
// on a page whose data calls all fail. Clear the saved login and send them to sign in again.
let signingOut = false;
async function signOutIfLoginRejected(error: unknown) {
  if (typeof window === "undefined" || signingOut) return;
  const res = (error as { response?: { status?: number; data?: { message?: string } } })?.response;
  if (res?.status !== 403 || res?.data?.message !== "Invalid or expired token") return;
  signingOut = true;
  try {
    const [{ store }, { logout }, { removeCookie }] = await Promise.all([
      import("../store"),
      import("../slices/authSlice"),
      import("../utils/removeCookie"),
    ]);
    store.dispatch(logout());
    removeCookie("token");
    // Give redux-persist a moment to write the signed-out state before the page reloads.
    await new Promise((r) => setTimeout(r, 300));
  } catch (e) {
    console.error(e, "sign-out after rejected login failed");
  }
  if (window.location.pathname !== "/login") {
    const back = window.location.pathname + window.location.search;
    window.location.assign(`/login?redirect=${encodeURIComponent(back)}`);
  }
}
