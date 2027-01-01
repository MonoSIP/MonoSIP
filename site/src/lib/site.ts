const version = "1.11.0";
const repo = "https://github.com/MonoSIP/MonoSIP";

export const site = {
  name: "MonoSIP",
  url: "https://www.monosip.com",
  repo,
  websiteRepo: "https://github.com/MonoSIP/MonoSIP",
  version,
  release: `${repo}/releases/tag/v${version}`,
  sourceZip: `${repo}/archive/refs/tags/v${version}.zip`,
  image: `ghcr.io/monosip/monosip:${version}`,
  sourceRevision: "9d08c4ba18b2c052ec2d83d11d712911f18f7100",
  developmentRevision: "9d08c4b",
  reviewed: "1 January 2027",
  description:
    "A self-hosted Asterisk PBX for small offices. Connect SIP providers, route calls with visual IVR, and give your team a browser softphone and voicemail inbox. Run it with Docker on your Linux server.",
};

/** Same path, new bytes. The query skips a CDN copy of the previous mark. */
export const brandFile = (file: string) => `/brand/${file}?v=2`;

export const sourceDoc = (file: string) =>
  `${site.repo}/blob/v${site.version}/docs/${file}.md`;

export const releaseHighlights = [
  {
    icon: "shield",
    title: "Names stay out of commands.",
    text: "Queue, ring group, flow and hold-music names, trunk codecs and caller numbers from outside are no longer written into Asterisk commands or config as given; a crafted name could run a command on the server.",
  },
  {
    icon: "phone",
    title: "Hold and attended transfer work.",
    text: "Hold in the browser softphone now really holds the call, and an attended transfer connects the two parties instead of dropping the consult call.",
  },
  {
    icon: "server",
    title: "Deletes and links are checked.",
    text: "A queue, ring group, schedule or trunk that is still in use is not deleted, and a route or queue cannot point at something that does not exist. Bad requests answer 400, 404 or 409 instead of 500.",
  },
];
export const referenceDocs = [
  [
    "FEATURES",
    "Feature reference",
    "The supported scope, from extensions to reporting.",
  ],
  ["INSTALL", "Installation", "Image tags, volumes, ports and first boot."],
  ["DEPLOY-VPS", "VPS deployment", "Host identity, media networking and TLS."],
  [
    "FLOW-DESIGNER",
    "Flow designer",
    "Node types, variables, simulation and versioning.",
  ],
  ["TTS", "Text to speech", "Edge Neural, offline Turkish EMA and caching."],
  [
    "USER-PORTAL",
    "Employee portal",
    "Calling, recordings, voicemail and forwarding.",
  ],
  ["API", "API reference", "Authentication, endpoints and webhook events."],
  [
    "ARCHITECTURE",
    "Architecture",
    "Services, signalling and storage boundaries.",
  ],
  [
    "SERVER-SECURITY",
    "Server security",
    "Access controls and operational configuration.",
  ],
  ["DATA-MODEL", "Data model", "The records and relationships behind the PBX."],
  [
    "TEST-PLAN",
    "Test plan",
    "The project's documented verification scenarios.",
  ],
  [
    "SCREENS",
    "Product workflows",
    "A reference to the administration screens.",
  ],
];

export const dockerCommand = `docker run -d --name monosip \\
  --restart unless-stopped \\
  -p 3000:3000 \\
  -p 5070:5070/udp \\
  -p 10000-10100:10000-10100/udp \\
  -v monosip-data:/data \\
  -e EXTERNAL_IP=203.0.113.10 \\
  -e PUBLIC_HOST=pbx.example.com \\
  -e MONOSIP_TRUNK_SIP_PUBLISHED=1 \\
  -e MONOSIP_RTP_PUBLISHED=1 \\
  ${site.image}`;

export const composeCommand = `git clone https://github.com/MonoSIP/MonoSIP.git
cd MonoSIP
git checkout v${site.version}
cp .env.example .env
chmod +x scripts/gen-certs.sh
./scripts/gen-certs.sh
docker compose up --build -d`;

export const docNav = [
  {
    slug: "getting-started",
    title: "Getting started",
    detail: "Install, configure and make your first call.",
    icon: "terminal",
  },
  {
    slug: "architecture",
    title: "Architecture",
    detail: "Understand the services behind every call.",
    icon: "network",
  },
  {
    slug: "ivr",
    title: "IVR & speech",
    detail: "Design call flows with APIs and neural voices.",
    icon: "flow",
  },
  {
    slug: "softphone",
    title: "Softphone & portal",
    detail: "Give every extension a home in the browser.",
    icon: "phone",
  },
  {
    slug: "voicemail",
    title: "Voicemail & forwarding",
    detail: "Route unanswered calls and manage your messages.",
    icon: "sound",
  },
  {
    slug: "integrations",
    title: "Integrations",
    detail: "Connect your phone system to your tools.",
    icon: "code",
  },
  {
    slug: "sip-trunks",
    title: "SIP providers",
    detail: "Connect a trunk and route numbers in and out.",
    icon: "server",
  },
  {
    slug: "schedules",
    title: "Business hours & time",
    detail: "Hours, holidays, time zone and an accurate clock.",
    icon: "clock",
  },
  {
    slug: "security",
    title: "Security & operations",
    detail: "Plan access, persistence and recovery.",
    icon: "shield",
  },
];
