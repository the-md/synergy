// Карты на Leaflet + OpenStreetMap: общая карта поездок, карта одной поездки и выбор точки в форме.
(function () {
  if (typeof L === 'undefined') return; // библиотека не загрузилась (нет интернета) — страница работает без карты
  var TILES = 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png';
  var ATTR = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';
  var RUSSIA = [58, 60];

  function baseMap(el) {
    var map = L.map(el, { scrollWheelZoom: false });
    L.tileLayer(TILES, { maxZoom: 18, attribution: ATTR }).addTo(map);
    return map;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // 1. Карта со списком поездок.
  var mapEl = document.getElementById('map');
  if (mapEl) {
    var points = JSON.parse(mapEl.dataset.points || '[]');
    var map = baseMap(mapEl);
    var markers = points.map(function (p) {
      return L.marker([p.lat, p.lng]).addTo(map).bindPopup(
        '<b><a href="/trips/' + p.id + '">' + escapeHtml(p.title) + '</a></b><br>' + escapeHtml(p.place) +
        (p.user ? '<br><small>@' + escapeHtml(p.user) + '</small>' : ''));
    });
    if (markers.length === 1) map.setView(markers[0].getLatLng(), Number(mapEl.dataset.zoom) || 9);
    else if (markers.length) map.fitBounds(L.featureGroup(markers).getBounds().pad(0.2));
    else map.setView(RUSSIA, 3);
  }

  // 2. Выбор точки в форме поездки.
  var picker = document.getElementById('picker');
  if (picker) {
    var latInput = document.getElementById('lat');
    var lngInput = document.getElementById('lng');
    var status = document.getElementById('geo-status');
    var pmap = baseMap(picker);
    var marker = null;

    function setPoint(lat, lng, zoom) {
      latInput.value = lat.toFixed(6);
      lngInput.value = lng.toFixed(6);
      if (!marker) {
        marker = L.marker([lat, lng], { draggable: true }).addTo(pmap);
        marker.on('dragend', function () {
          var ll = marker.getLatLng();
          setPoint(ll.lat, ll.lng);
        });
      } else {
        marker.setLatLng([lat, lng]);
      }
      if (zoom) pmap.setView([lat, lng], zoom);
    }

    var lat = parseFloat(picker.dataset.lat);
    var lng = parseFloat(picker.dataset.lng);
    if (!isNaN(lat) && !isNaN(lng)) setPoint(lat, lng, 10);
    else pmap.setView(RUSSIA, 3);

    pmap.on('click', function (e) { setPoint(e.latlng.lat, e.latlng.lng); });

    // Ручной ввод координат тоже двигает маркер.
    [latInput, lngInput].forEach(function (input) {
      input.addEventListener('change', function () {
        var a = parseFloat(latInput.value.replace(',', '.'));
        var b = parseFloat(lngInput.value.replace(',', '.'));
        if (!isNaN(a) && !isNaN(b)) setPoint(a, b, 10);
      });
    });

    // Геолокация браузера (работает только по HTTPS или на localhost).
    document.getElementById('geolocate').addEventListener('click', function () {
      if (!navigator.geolocation) { status.textContent = 'Браузер не поддерживает геолокацию.'; return; }
      status.textContent = 'Определяем местоположение…';
      navigator.geolocation.getCurrentPosition(function (pos) {
        setPoint(pos.coords.latitude, pos.coords.longitude, 12);
        status.textContent = 'Готово: точность около ' + Math.round(pos.coords.accuracy) + ' м.';
      }, function (err) {
        status.textContent = err.code === 1
          ? 'Доступ к геопозиции запрещён — выберите точку на карте вручную.'
          : 'Не удалось определить местоположение — выберите точку на карте вручную.';
      }, { enableHighAccuracy: true, timeout: 10000 });
    });
  }
})();
