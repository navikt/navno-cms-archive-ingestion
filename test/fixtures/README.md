# Fixtures

`pages/` has pages exactly as www.nav.no served them on 2026-11-27. They were fetched with `curl --compressed`, and have
not been changed since. Each file is the complete HTML that the frontend renders, including the decorator, so a test
that uses a fixture tests the parser on real HTML.

| File                           | URL                                                                                                                                                                                                                                                            | Why it was chosen                                                               |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `pages/aap.html`               | https://www.nav.no/aap                                                                                                                                                                                                                                         | A product page with accordions, a "read more", a Qbrick video, tables and menus |
| `pages/statistikk-arkiv.html`  | https://www.nav.no/no/nav-og-samfunn/statistikk/arbeidssokere-og-stillinger-statistikk/relatert-informasjon/stonader-til-arbeidssokere45                                                                                                                       | A legacy article with six attachments, which are PDF and Excel files            |
| `pages/statistikk-tabell.html` | https://www.nav.no/no/nav-og-samfunn/statistikk/arbeidssokere-og-stillinger-statistikk/ekstra-stor-tabell/tabell-8.personer-med-avgang-fra-status-nedsatt-arbeidsevne-som-6-maneder-senere-var-registrert-som-arbeidstaker.201901-til-202003.antall-og-prosent | A `large-table`, which is the content type of most of the statistics pages      |

Don't put a file here that this package produced. A fixture is a response from another system, saved as it was received.

To record a new fixture:

```
curl --compressed -o test/fixtures/pages/<name>.html https://www.nav.no/<path>
```

Choose pages without personal data. A press release that has the phone number of a contact person must not be a fixture.
