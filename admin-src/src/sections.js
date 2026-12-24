import {
  LayoutDashboard, Users as UsersIcon, Mail, BookOpen, Bell, CreditCard,
  FileText, UserCog, ScrollText, SlidersHorizontal, History, Wallet, Send, ShoppingCart, TicketPercent, Plug, BadgeCheck, Bug, UserMinus, LayoutTemplate, Flag,
  BarChart3, Radio, Megaphone, Undo2, Webhook, ShieldQuestion, ShieldCheck,
} from "lucide-react";

/* سجلّ الأقسام: المفتاح والاسم والأيقونة والصلاحيات في موضع واحد. تقرؤه القائمة الجانبية (App.jsx)
   ورأس كل صفحة (PageTitle في ui.jsx)، فلا تختلف أيقونة القسم بين موضعين. */

/* تبويبات «المالية» — كل تبويب بصلاحيته، وأيّ واحدة منها تفتح القسم. */
export const BILLING_TABS = [
  { key: "kpis", icon: BarChart3, label: "المؤشرات", perm: "reports:view_kpis" },
  { key: "subscriptions", icon: BadgeCheck, label: "الاشتراكات", perm: "subscriptions:view" },
  { key: "payments", icon: CreditCard, label: "المدفوعات", perm: "payments:view" },
  { key: "refunds", icon: Undo2, label: "الاستردادات", perm: "refunds:view" },
  { key: "events", icon: Webhook, label: "أحداث الدفع", perm: "webhooks:view" },
  { key: "holds", icon: ShieldQuestion, label: "أحداث محجوزة", perm: "payments:view" },
  { key: "integrity", icon: ShieldCheck, label: "سلامة البيانات", perm: "reports:view_integrity" },
];
const BILLING_PERMS = BILLING_TABS.map((t) => t.perm);

export const SECTIONS = [
  { key: "overview",     group: "watch", label: "نظرة عامة",     icon: LayoutDashboard,   perms: ["overview:view"] },
  { key: "visitors",     group: "watch", label: "زوار الموقع",   icon: Radio,             perms: ["overview:view"] }, // KANAF-ORD-0061
  { key: "users",        group: "watch", label: "المستخدمون",     icon: UsersIcon,         perms: ["users:view"] },
  { key: "messages",     group: "watch", label: "الرسائل",        icon: Mail,              perms: ["messages:view"] },
  { key: "sent",         group: "watch", label: "الرسائل المرسلة", icon: Send,              perms: ["notifications:view_sent"] },
  { key: "content",      group: "ops",   label: "المحتوى",        icon: BookOpen,          perms: ["content:view"] },
  { key: "notifications",group: "ops",   label: "الإشعارات والتسويق", icon: Bell,          perms: ["notifications:view"] },
  { key: "pixels",       group: "ops",   label: "بكسلات الإعلانات", icon: Megaphone,       perms: ["app_settings:view"] }, // KANAF-ORD-0062
  { key: "carts",        group: "ops",   label: "السلات المتروكة", icon: ShoppingCart,      perms: ["carts:view"] },
  { key: "plans",        group: "ops",   label: "الباقات",        icon: CreditCard,        perms: ["plans:view"] },
  { key: "subscribers",  group: "ops",   label: "الاشتراكات",     icon: BadgeCheck,        perms: ["subscriptions:view"] }, // KANAF-ORD-0013 §6
  { key: "cancelled-members", group: "watch", label: "الأعضاء الملغون", icon: UserMinus,      perms: ["members:view_cancelled"] }, // KANAF-ORD-0013 §8
  { key: "sanad-reports", group: "watch", label: "بلاغات سند",    icon: Flag,              perms: ["sanad_reports:view"] }, // KANAF-ORD-0042 §2 — للمالك
  { key: "discounts",    group: "ops",   label: "أكواد الخصم",    icon: TicketPercent,     perms: ["discounts:view"] },
  { key: "invoices",     group: "ops",   label: "الفواتير",       icon: FileText,          perms: ["invoices:view", "credit_notes:view"] },
  // KANAF-ORD-0001 R15-09 — الشاشات المالية التي كانت مبنية في الخادم بلا واجهة
  { key: "billing",      group: "ops",   label: "المالية",        icon: Wallet,            perms: BILLING_PERMS },
  { key: "settings",     group: "gov",   label: "الإعدادات",      icon: SlidersHorizontal, perms: ["billing_settings:view", "tax_settings:view", "app_settings:view"] },
  { key: "integrations", group: "gov",   label: "التكاملات",      icon: Plug,              perms: ["integrations:manage"] },
  { key: "admin-users",  group: "gov",   label: "حسابات الإدارة", icon: UserCog,           perms: ["admins:view"] },
  { key: "audit-log",    group: "gov",   label: "سجل الإجراءات",  icon: History,           perms: ["audit_log:view_actions"] },
  { key: "access-log",   group: "gov",   label: "سجل الوصول",     icon: ScrollText,        perms: ["audit_log:view_reads"] },
  { key: "templates",    group: "gov",   label: "قوالب الرسائل",  icon: LayoutTemplate,    perms: ["app_settings:view"] }, // KANAF-ORD-0013 §9
  { key: "errors",       group: "gov",   label: "أخطاء النظام",   icon: Bug,               perms: ["errors:view"] }, // KANAF-ORD-0013 §11
];
