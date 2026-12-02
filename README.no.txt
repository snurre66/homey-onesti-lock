Pålitelig lokal Zigbee-styring og PIN-administrasjon for Onesti Products AS / EasyAccess smarte dørlåser direkte i Homey.

Støttede dørlåser:
- Onesti / EasyAccess EasyFingerTouch
- Onesti / EasyAccess EasyCodeTouch (inkludert easyCodeTouch_v1)

Hovedfunksjoner:
- Verifisert låsing og opplåsing: Leser aktivt tilbake faktisk låsestatus over Zigbee med automatisk nytt forsøk, feiler Flow-kortet og utløser varsel hvis låsen ikke bekrefter ny status.
- Innebygd FIFO-kommandokø: Serialiserer endringer i autolås og lås/lås opp-kommandoer med konfigurerbar pause slik at sovende Zigbee-moduler ikke mister tette kommandoer.
- Trygge omstarter: Konfigurerer Zigbee-rapportering kun ved første paring slik at app-oppdateringer og omstarter ikke låser modulen.
- Komplette enhetsfunksjoner: Låsestatus, egen Autolås-bryter, nøyaktig 0-100 % batterinivå, konfigurerbar batterialarm og lesbar siste-hendelse-flis.
- Atomiske Flow-handlinger: «Lås og aktiver autolås (verifisert)» og «Lås opp og deaktiver autolås (dagmodus)» som verifiseres forbi låsens 7-sekunders autolås-timer.
- Interaktiv PIN-administrasjon (App-innstillinger) og Flow-kort: Administrer navngitte bruker-PIN-koder (plass 3-50), beskytt masterplass 1-2, oppdag eksisterende aktive plasser automatisk ved bruk på døren, gi lokale brukernavn, generer tilfeldige koder og opprett omstartssikre midlertidige gjeste-PIN-koder med automatisk utløp og sletting.
- Enhetsinformasjon i enhetsinnstillinger: Viser låsmodulens fastvareversjon og maskinvare/Zigbee-stack. Connect-moduler med versjon 4.7.98 eller nyere kan oppdateres via Bluetooth med mobilappen nRF DFU (http://qr.nimly.io/zkqrvx4) innen 4 minutter etter at batteriene settes inn på nytt.
