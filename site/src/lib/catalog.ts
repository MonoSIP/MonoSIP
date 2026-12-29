import type { Locale } from "./locale";
import { docNav, referenceDocs, releaseHighlights } from "./site";

const docNavTr = [
  {
    title: "Başlarken",
    detail: "Kurun, yapılandırın ve ilk aramayı yapın.",
  },
  {
    title: "Mimari",
    detail: "Her aramanın arkasındaki servisleri anlayın.",
  },
  {
    title: "IVR ve konuşma",
    detail: "API’ler ve nöral seslerle çağrı akışı tasarlayın.",
  },
  {
    title: "Yazılımsal telefon ve portal",
    detail: "Her dahiliye tarayıcıda bir yer verin.",
  },
  {
    title: "Sesli mesaj ve yönlendirme",
    detail: "Cevapsız aramaları yönlendirin, mesajlarınızı yönetin.",
  },
  {
    title: "Entegrasyonlar",
    detail: "Telefon sistemini araçlarınıza bağlayın.",
  },
  {
    title: "SIP sağlayıcıları",
    detail: "Hat bağlayın, numaraları içeri ve dışarı yönlendirin.",
  },
  {
    title: "Mesai saatleri ve zaman",
    detail: "Saatler, tatiller, saat dilimi ve doğru saat.",
  },
  {
    title: "Güvenlik ve işletim",
    detail: "Erişim, kalıcılık ve kurtarmayı planlayın.",
  },
];

const referenceTr = [
  ["Özellik referansı", "Desteklenen kapsam, dahiliden raporlamaya."],
  ["Kurulum", "İmaj etiketleri, birimler, portlar ve ilk açılış."],
  ["VPS kurulumu", "Sunucu kimliği, ortam ağı ve TLS."],
  ["Akış tasarımcısı", "Düğüm türleri, değişkenler, simülasyon ve sürümleme."],
  ["Metinden sese", "Edge Neural, çevrimdışı Türkçe EMA ve önbellek."],
  ["Çalışan portalı", "Arama, kayıtlar, sesli mesaj ve yönlendirme."],
  ["API referansı", "Kimlik doğrulama, uçlar ve webhook olayları."],
  ["Mimari", "Servisler, sinyal ve depolama sınırları."],
  ["Sunucu güvenliği", "Erişim denetimleri ve işletim yapılandırması."],
  ["Veri modeli", "Santralin arkasındaki kayıtlar ve ilişkiler."],
  ["Test planı", "Projenin belgelenmiş doğrulama senaryoları."],
  ["Ürün akışları", "Yönetim ekranlarına bir referans."],
];

export const highlightsTr = [
  {
    icon: "shield" as const,
    title: "Yüksek veya kritik açık yok.",
    text: "Yüksek önemdeki tüm bağımlılık açıkları yamalandı; pnpm audit yüksek veya kritik seviyede bulgu göstermiyor.",
  },
  {
    icon: "network" as const,
    title: "Sağlamlaştırılmış WebSocket ve yönlendirici.",
    text: "ws, canlı ve telefon soketlerindeki pong seli bellek tüketmesini kapatır; React Router, rota manifesti DoS’unu ve bir prototype pollution açığını giderir.",
  },
  {
    icon: "server" as const,
    title: "Daha sıkı sertifika işleme.",
    text: "Let’s Encrypt istemcisi subjectAltName ana makine kontrolü ve imza doğrulama düzeltmeleri olan node-forge ile, fetch-signal prototype pollution açığı olmayan bir axios kullanır.",
  },
];

export function navFor(locale: Locale) {
  if (locale === "en") return docNav;
  return docNav.map((item, index) => ({ ...item, ...docNavTr[index] }));
}

export function referencesFor(locale: Locale) {
  return referenceDocs.map((entry, index) =>
    locale === "en"
      ? entry
      : ([entry[0], referenceTr[index][0], referenceTr[index][1]] as [
          string,
          string,
          string,
        ]),
  );
}

export function highlightsFor(locale: Locale) {
  return locale === "tr" ? highlightsTr : releaseHighlights;
}
