# Moduł Loony dla Venoma

Wymagany host Venom zawierający commit `0922b44b8b9a2c956a4db1014ce5bac4c0d70afe` ze wspólnym kokpitem baterii. Przed aktualizacją modułu zaktualizuj hosta.

Moduł udostępnia natywny ekran Loony i montuje wspólny router Loona-Robot w backendzie Venoma.

Moduł 0.5.0 wymaga SDK Loona-Robot 0.4.0. Odczyt `GET /api/loona/v1/status` zwraca jednorazowy `movement_token`, który panel przesyła do `/movements` lub `/program/direction`. W programie nadal obowiązuje także `input_id` kroku. Bez tokenu kierunki pozostają wyłączone.

Sterownik jest instalowaną paczką Python. Venom tworzy jeden kontroler Loony na czas życia backendu.
Panel i API używają zwykłego wejścia HTTP Venoma. Uruchomienie modułu pozostawia sesję pilota nieaktywną.

## Pilot Loony na komputerze i telefonie

Frontend wymaga wersji hosta ze wspólnym komponentem `RobotPilot`. Na ekranie **Pilot** wybierz **Zarezerwuj**, a następnie **Uruchom podgląd**. Jazda ciągła wymaga obrazu WebRTC z tej karty przeglądarki, pozycji stojącej, potwierdzonego STOP i świeżego odczytu baterii co najmniej 20%. Joystick korzysta z `/teleop` w trybie kamery. Zwolnienie joysticka, zmiana kierunku podstawowego, utrata obrazu lub przełączenie widoku przerywają jazdę. Przed kolejnym ruchem wycentruj joystick. **Strzałki** zachowują sterowanie krokowe.

W **Programowaniu** kamera pozostaje obok edytora. Kierunek dla oczekującego kroku programu podajesz osobnym kontrolerem. **Multimedia** zawierają pozycje głowy i uszu, jasność ekranu, akcje, pokazy i przesyłanie plików. **Stan** pokazuje telemetrię i obsługę ładowania, **Ustawienia** obejmują prywatność i interakcje, **Zaawansowane** pokazują stan napędu i wiek odczytów, a **Dziennik** zachowuje notatki i eksport JSON.

## Venom Vision

Przycisk Vision na aktywnym podglądzie włącza wykrywanie obiektów. Do analizy trafiają klatki z bieżącego obrazu WebRTC lub udostępnionego podglądu. Funkcja wymaga aktywnego modułu Vision w Venomie. Domyślnie jest wyłączona, nie otwiera drugiej sesji z Looną i nie wysyła poleceń sterowania.

### Wspólne sterowanie kamerą i prywatnością

Vision i Smart Life odczytują stan z `GET /api/loona/v1/camera/control`.
Odpowiedź rozróżnia dostępność, potwierdzony stan kamery, świeży obraz, ustawienia prywatności i generację rezerwacji. Zmiana przez `POST /api/loona/v1/camera/control` wymaga aktualnego `reservation_generation`, pola `key` (`camera`, `microphone`, `voice_interaction` albo `ai_draw`) i wartości logicznej `enabled`. Musi istnieć aktywna rezerwacja pilota, potwierdzony STOP i obsługiwane ustawienie.

Wyłączenie kamery lub mikrofonu kończy istniejące WebRTC przed zmianą prywatności, zachowując rezerwację pilota. Włączenie dostępu pozwala ponownie uruchomić podgląd z panelu Loony. API zwraca zaobserwowany stan po potwierdzeniu robota; brak potwierdzenia, zmiana rezerwacji lub zajętość przerywają polecenie.

## Pasywny odczyt próbki

W procesie backendu utwórz jeden czytnik dla istniejącego kontrolera. Każde
wywołanie zwraca najwyżej jedną klatkę. Nie otwiera sesji, nie pobiera tokenu
ruchu i nie zapisuje obrazu.

```python
from venom_module_loona.observations import LoonaObservationReader

reader = LoonaObservationReader()
sample = reader.read(app.state.loona_service.controller, episode_id="ep-01")
if sample is not None:
    observation, jpeg = sample.metadata, sample.jpeg
```

`observation` jest słownikiem zgodnym z `ObservationV1`. Zawiera skrót SHA-256
przesłanego przez przeglądarkę JPEG (`origin_id`) oraz identyfikatory sesji
pilota i otwarcia WebRTC w postaci skrótów. Przy dalszych przekształceniach
obrazu zachowaj pierwotny `origin_id`. Czas `source_ms` pochodzi z publikacji
w buforze SDK na hoście. `age_floor_ms` pomija wcześniejsze opóźnienie WebRTC,
kodowania i przesyłania. Ekspozycja pozostaje nieznana. Ocena jakości wymaga
dekodowania obrazu po stronie odbiorcy.

`None` oznacza brak próbki, m.in. przy zajętej blokadzie, zmianie sesji lub
bufora, publikacji sprzed co najmniej 2 s, cofnięciu licznika w tej samej
generacji albo powtórzeniu jednego z 64 ostatnio przyjętych JPEG. Czytnik
sprawdza granice JPEG i limit 512 KiB. Ponowne zakodowanie obrazu może
zmienić skrót, dlatego świeżość sceny wymaga niezależnego pomiaru.

### Odczyt historii mobilnej (M14)

`venom_module_loona.mobile_observations` normalizuje zapisane dowody dla Vision.
Funkcje działają lokalnie, bez kontrolera, rezerwacji i bez zapisywania obrazu.

```python
from pathlib import Path
from venom_module_loona.mobile_observations import read_archive, normalize_observation

archive = read_archive(Path("/path/to/camera-reference/manifest.json"))
observations = archive["observations"]
# Konwersja już odczytanej próbki z LoonaObservationReader:
if sample is not None:
    evidence = normalize_observation(sample, record_ref="ep-01/frame-01")
```

Manifest z kamer zawiera `samples`. Rekord `source="loona/rgb"` wskazuje
lokalny plik JPEG, `bytes`, `sha256` oraz opcjonalne `received_utc` i
`frame_metadata`. Adapter sprawdza granice JPEG, rozmiar, skrót i przynależność
pliku do katalogu archiwum. Zwraca skrót manifestu, listę dowodów, błędy
odrzuconych rekordów (`rejected`) i braki czasowe (`issues`). Identyfikatory
rekordów muszą spełniać format Vision. Powtórne wpisy o tym samym identyfikatorze
są odrzucane indywidualnie, aby zachować poprawne rekordy archiwum. Czasy
w milisekundach podlegają granicy dokładnej reprezentacji liczb całkowitych
w JSON (2^53 − 1).

Odczyt zachowuje czas odbioru oraz `frame_age_seconds_at_request` przeliczony
na `publication_age_ms`, jeżeli istnieje. Identyfikator sesji mediów jest
haszowany. `drive_state` opisuje zapisany stan poleceń sterownika. Nie stanowi
pomiaru ruchu lub potwierdzenia aktualnej pozy. Dla próbek pasywnego czytnika
publikacja i odbiór zachowują osobne znaczniki w zegarze monotonicznym hosta,
ograniczone do generacji sesji mediów.

Brak odometrii i telemetrii sparowanej z klatką jest jawny (`odometry_available`
i `telemetry_available` są `false` dla tych dowodów). Ekspozycja, położenie,
kierunek kamery i strefa pozostają nieznane. Każda projekcja na podstawie
kalibracji oraz kwalifikacja pozy metrycznej należy do Vision i wymaga
odpowiedniego dowodu dla danej klatki.

## Sterowanie XR

Sesja WebXR używa `POST /api/loona/v1/teleop` z aktywnym pilotem i identyfikatorem jego podglądu.
Pierwsza próbka `neutral` nie zawiera tokenu ani położenia głowy. Kolejne próbki wymagają jednorazowego tokenu.
Pole `head` przyjmuje wartości 300–550 dla `neutral`, `hold` i `move`. SDK 0.3.0 wysyła ustawienie głowy
i prędkość w jednej ramce. Przy zwykłym STOP w tej samej sesji zachowuje ostatnią wysłaną pozycję.

Jazda trwa przy kolejnych ważnych próbkach, z nadzorem do 350 ms od wydania poprzedniego tokenu
i domyślnie do 300 ms od zmiany numeru klatki (`observation="camera"`).
Tryb bezpośredni wymaga rezerwacji z lokalnego panelu PC oraz lokalnego połączenia przy każdej próbce. Wejście LAN i przeglądarka Questa korzystają z kamery. Ponowienie rezerwacji nie zmienia jej uprawnień.
W sesji PC z obserwacją robota na miejscu (`observation="direct"`) przerwa w dopływie klatek nie kończy ruchu.
Wybór jest stały od pierwszej próbki. W obu trybach obowiązują ta sama rezerwacja, aktywna sesja mediów,
kontrola kolejności i czas ważności poleceń. Odczyt baterii musi mieć najwyżej 30 s i wskazywać co najmniej 20%.
Zmiana kierunku podstawowego wymaga STOP i nowej próbki `neutral`. HTTP 409 z `TELEOP_NEUTRAL` po STOP
oznacza, że trzeba poczekać na gotowość i ponowić samą próbkę neutralną. Inne błędy nie zezwalają na ruch.
Potwierdzenie API oznacza przyjęcie polecenia przez pilota. Stan napędu i kąt kamery wymagają obserwacji.

## Instalacja i konfiguracja

Zachowaj checkout modułu pod `/home/ubuntu/venom/modules/venom-module-loona`.
Stamtąd Venom odczyta `module.json` i zbuduje ekran sterowania.
Podłącz istniejące zależności frontendu Venoma tak jak w module Rider:

```bash
cd /home/ubuntu/venom/modules/venom-module-loona
ln -sT ../../web-next/node_modules node_modules
```
W środowisku Venoma zainstaluj sprawdzone paczki obu repozytoriów. Moduł
wymaga `loona-robot[http]==0.4.0`. Przykład instalacji przygotowanych wheelów
z lokalnego katalogu:

```bash
VENOM=/home/ubuntu/venom
WHEELS=/ścieżka/do/wheeli
"$VENOM/.venv/bin/python" -m pip install --no-index --find-links "$WHEELS" \
  "$WHEELS/venom_module_loona-0.5.0-py3-none-any.whl"
```

Umieść w tym katalogu wheel `loona-robot` oraz ewentualne zależności, których
nie ma w środowisku Venoma. Sam start używa już zainstalowanych paczek.

Utwórz prywatny plik TOML poza repozytorium i wskaż jego pełną ścieżkę w profilu uruchomienia Venoma.
Przykład dla użytkownika `ubuntu`:

```toml
host = "ADRES_IP_ROBOTA"
certificate_sha256 = "ZWERYFIKOWANY_ODCISK_SHA256"
profile = "account.json"
# Opcjonalnie dla sieci lokalnej z maską /23
# discovery_cidr = "192.168.0.0/23"

[tls]
ca = "ca.pem"
client_cert = "client.pem"
client_key = "client.key"
```

Podstaw dane robota i działający profil konta Loony. Profil oraz klucz trzymaj
w prywatnym katalogu czytelnym dla procesu Venoma. W module ustawienia sprzętu
są przypisywane przez konfigurację hosta. Zmiana pliku wymaga ponownego
uruchomienia backendu.

Po zmianie adresu przez DHCP moduł najpierw sprawdza zapisany adres, a potem
szuka tego samego certyfikatu w sieci `/24`. Opcjonalne pole `discovery_cidr`
przed sekcją `[tls]` zastępuje domyślną sieć. Podaj adres sieci IPv4 w zapisie
CIDR, który obejmuje zapisany `host`, mieści się w prywatnym zakresie RFC 1918
i zawiera najwyżej 512 adresów (`/23` lub węższy). Przykładowy zakres pozwala
odnaleźć robota po zmianie adresu z `192.168.0.244` na `192.168.1.246`.
Nieprawidłowy zakres blokuje uruchomienie sesji.

W istniejącym profilu Venoma ustaw:

```dotenv
LOONA_CONFIG_PATH=/home/ubuntu/.config/venom/loona/loona.local.toml
NEXT_PUBLIC_FEATURE_LOONA=true
```

Do listy `API_OPTIONAL_MODULES` dopisz, zachowując istniejące wpisy:

```text
manifest:/home/ubuntu/venom/modules/venom-module-loona/module.json
```

Wygeneruj standardową nawigację modułów Venoma i uruchom istniejący profil.
Wybierz **Robot Loona** w menu. Widok `/loona` zawiera kontrolki sesji, jazdy, głowy, osobnych uszu, jasności ekranu i pokazów, telemetrię, dziennik oraz podgląd i audio WebRTC. Jako pozycję wyjściową głowa przyjmuje `400`, a oba uszy `1200`. Najniższa sprawdzona jasność to `10`. Używa motywu oraz języka Venoma.
Trasy sterownika są pod `/api/loona/v1`. Standardowe wejście HTTP Venoma obsługuje ekran i API na tym samym porcie. Poprzedni adres `/api/loona/pilot/` prowadzi do `/loona`.

## Sesja i obserwacja

Panel używa uprawnień operatora Venoma. Żądania mutujące wymagają tego samego
originu i stosują politykę mutacji środowiska. Uprawniony STOP zachowuje
pierwszeństwo. Podgląd stanu i dostawca obserwacji integracji czytają ostatni
wynik bez podtrzymywania sesji. Aktywny panel odpowiada za własne
podtrzymanie po jawnym otwarciu sesji.

Ta wersja udostępnia ręczną obsługę i pasywną obserwację. Sterowanie z rozmowy
pozostaje etapem po uzgodnieniu własności sesji i reakcji na utratę połączenia.
Tryb samodzielny Loona-Robot wyłącz przed podłączeniem modułu do fizycznego
urządzenia.

## Ładowanie i automatyczne odzyskiwanie pilota

W ustawieniach Loony można zmienić automatyczne ładowanie, ładowanie przy
braku interakcji, progi baterii, priorytet, wyjazd po ładowaniu lub przywitaniu
oraz godziny ciszy. Zapis jest potwierdzany ponownym odczytem robota.

Włącz automatyczny wyjazd, ustaw jego próg i rozpocznij cykl przy zatrzymanym
pilocie i zamkniętym podglądzie. Potwierdź gotową stację, wolny przejazd
i nadzór. Sterownik zwalnia pilota, aby firmware mógł dokować autonomicznie.
Powiedz „Hello Loona, go to charging” lub poczekaj na automatyczne dokowanie.
Backend utrzymuje rezerwację Venoma, monitoruje tryb ładowania (18000),
toleruje utratę sieci i po dwóch świeżych odczytach wyjazdu z osiągniętym
progiem baterii odzyskuje pilota oraz wysyła STOP. Panel pokazuje ostatnią
potwierdzoną baterię. Cykl działa po zamknięciu strony, gdy backend pozostaje
uruchomiony. Można go przerwać przyciskiem odzyskania sesji.

Trasy API (pod `/api/loona/v1`) to `POST /settings/recharge`,
`POST /charging/start` z `operator_ready: true`, `POST /charging/cancel`
oraz `GET /status`.

## Lokalna próba JPG i MP4

W profilu testowym ustaw `PYTHONPATH` backendu tak, aby jako pierwszą pozycję
wskazywał checkout Loona-Robot z gałęzi `local/loona-blockly`. Panel pokazuje
pole wyboru pliku, gdy wspólny sterownik zgłosi `blockly_display` w
`GET /api/loona/v1/capabilities`. Przy aktywnym pilocie wybierz plik JPG lub
krótki MP4 do 8 MiB. Panel pokazuje wynik operacji. Po powrocie do aktywnego trybu pilota
ponownie otwiera wcześniej używany podgląd, jeżeli panel nadal jest właścicielem
sesji i w stanie robota nie ma aktywnego podglądu.

Próba na fizycznej Loonie wymaga, aby robot mógł pobrać tymczasowy ZIP z adresu
LAN backendu. W WSL z siecią NAT sprawdź tę trasę osobno od dostępu panelu
do API.
