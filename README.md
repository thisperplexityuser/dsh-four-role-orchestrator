# dsh-four-role-orchestrator

پلاگین ستاپ چهارنقشی برای DeepSeek Harness (نسخه‌های 0.3.x):
مهندس، روان‌شناس، بازرس، ناظر (Snitch) و منشی.

این ریپو فقط خود پلاگین و تنظیمات نقش‌هاست. هیچ api key، توکن، رمز، تنظیم مدل سرور، حافظه‌ی شخصی یا تاریخچه‌ی چتی داخلش نیست.

## نصب از گیت‌هاب

پیش‌نیاز: اپ رسمی DeepSeek Harness Desktop یک بار باز شده باشد و از منوی برنامه گزینه‌ی `Manage dsh Command…` → `Install` فعال شده باشد.

بعد اپ را کامل ببند (از tray هم خارج شو) و در ترمینال اجرا کن:

```text
dsh plugin --profile desktop add github:thisperplexityuser/dsh-four-role-orchestrator
```

یا در Plugin Management دی‌اس‌هارنس، این آدرس گیت‌هاب را به‌عنوان منبع افزودن کنید:

```text
https://github.com/thisperplexityuser/dsh-four-role-orchestrator
```

بعد اپ را باز کن و یک سشن جدید بساز. پیش‌فرض باید `Four-Role Main` باشد و دکمه‌ی `Snitch` باید دیده شود.

مدل و کلید مدل را جداگانه در تنظیمات مدل‌های خود دی‌اس‌هارنس تنظیم کن؛ این پلاگین به مدل پیش‌فرض همان نصب وصل می‌شود.

## چه چیزهایی داخل پلاگین است؟

- منطق چهار نقش و چرخه‌ی مهندس ← بازرس ← روان‌شناس
- پنل Snitch و فید زنده‌ی ناظر
- پرامپت مهندس (`prompts/engineer.txt`) و پرامپت روان‌شناس (`prompts/shrink.txt`)
- پریست‌های `four-role-main`، `engineer`، `shrink`، `narrator`، `verifier` و `secretary`
- سقف‌ها و زمان‌بندهای ستاپ
- ابزار ویندوزی PowerShell در کنار bash برای بازرس

## مسیر داده‌ها

- حافظه‌ی منشی: `%USERPROFILE%\.dsh\memory`
- حالت‌ها و فید ناظر: `%USERPROFILE%\.dsh\four-role-state`

## حذف

```text
dsh plugin --profile desktop remove dsh-four-role-orchestrator
```
