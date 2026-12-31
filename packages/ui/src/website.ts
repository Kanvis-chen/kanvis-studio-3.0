export const KANVIS_HOMEPAGE_URL = "https://kanvis-chen.github.io/kanvis-site/";

function trackedWebsiteUrl(path: string, campaign: string, content: string, hash = ""): string {
  const url = new URL(path, KANVIS_HOMEPAGE_URL);
  url.searchParams.set("utm_source", "kanvis_studio");
  url.searchParams.set("utm_medium", "product");
  url.searchParams.set("utm_campaign", campaign);
  url.searchParams.set("utm_content", content);
  if (hash) url.hash = hash;
  return url.toString();
}

export const KANVIS_MAXAPI_URL = "https://maxapi.vip/register?aff=JnG8";
export const KANVIS_WORKFLOWS_URL = trackedWebsiteUrl("./", "workflow_services", "workflows", "products");
export const KANVIS_COURSE_URL = trackedWebsiteUrl("./", "workflow_services", "courses", "projects");
export const KANVIS_PERSONAL_SYSTEM_URL = trackedWebsiteUrl("./", "workflow_services", "personal_system", "partner");
export const KANVIS_ENTERPRISE_URL = trackedWebsiteUrl("./", "workflow_services", "enterprise", "services");
export const KANVIS_CONSULT_URL = trackedWebsiteUrl("./", "workflow_services", "consult", "services");
export const KANVIS_API_PAGE_URL = trackedWebsiteUrl("./", "workflow_services", "api_relay", "api");
