# Fotos herunterladen und Entwürfe nachträglich trennen

„Alle Fotos und Entwürfe herunterladen“ erzeugt lokal eine ZIP-Datei mit den verfügbaren Originalfotos, andernfalls dem bestmöglichen lokal vorhandenen Bild. Die Zuordnung zu Artikeln und die Bildreihenfolge bleiben über Ordner mit SKU erhalten. Nicht zugeordnete Bilder stehen in „Weitere-Fotos“. CSV und JSON ergänzen das Archiv. Nicht lesbare Bilder werden sichtbar gemeldet und im Archiv aufgelistet. Es werden keine Bilder nach Supabase hochgeladen und keine Originale gelöscht.

Die Fotozuordnung ist aus der Entwurfsansicht über „Fotos zuordnen / Brillen trennen“ erreichbar. „Danach trennen“ setzt ausschließlich die beiden geänderten Artikel auf neue Analyse. Andere Entwürfe, deren manuelle Änderungen und sämtliche Fotos bleiben erhalten. „Fehlende Entwürfe erstellen“ bearbeitet nur die noch offenen Artikel. Die neue zweite Brille braucht eine eigene SKU. Zurück zu den Entwürfen wechselt die Ansicht ohne Neuanalyse.

Bereits veröffentlichte, laufende oder nach einem Veröffentlichungsversuch noch ungeklärte Artikel werden nicht umgruppiert. Das gilt auch für das Verschieben, Löschen und Sortieren ihrer Fotos.

Eingaben: Für Touch-Geräte mindestens 16 px Feldschrift gegen automatisches iPhone-Zoomen; stabile Fläche für Speichermeldungen; Titelfeld wird ohne zwischenzeitliches Zusammenklappen gemessen. Eingaben halten ihre Bildschirmposition bei synchronen Validierungsänderungen.

## Nicht zugeordnete Fotos bestätigen

Im Bereich „Bitte prüfen“ bilden die offenen Fotos zunächst eine vorgeschlagene Einheit. „Diese Fotos gehören zu einer Brille – bestätigen“ übernimmt alle diese Bilder als einen neuen Artikel. Sind mehrere Brillen enthalten, kann unter dem letzten Foto jeder Brille „Danach trennen“ gewählt werden. Die Einheiten werden mit separaten Überschriften angezeigt; „Trennung aufheben“ verbindet angrenzende Einheiten wieder.

„Zuordnung bestätigen (N Brillen)“ übernimmt die vollständige Aufteilung in neue Artikel, ohne Fotos zu kopieren oder zu löschen. Danach erstellt „Fehlende Entwürfe erstellen“ genau einen Entwurf je neuer Einheit. Solange offene Fotos unbestätigt sind, kann dieser Schritt sie nicht unbemerkt auslassen. Eine veränderte, unvollständige oder doppelte Zuordnung wird abgewiesen. Bestehende Entwürfe bleiben erhalten; die bestätigte Aufteilung wird mit dem lokalen Batch gespeichert.
