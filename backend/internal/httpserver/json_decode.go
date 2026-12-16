package httpserver

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"reflect"
	"strconv"
	"strings"
)

// decodeJSON decodes a JSON request body (capped at 1 MiB) into dst, transparently
// accepting BigInt-safe numeric strings (e.g. "150000" for netGrams / pricePerKgPaise)
// ONLY when the corresponding Go target field is a numeric type (int*, uint*, float*).
// String fields (phones, PINs, account numbers, UTRs) are never altered.
func decodeJSON(w http.ResponseWriter, r *http.Request, dst any) bool {
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<20))
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"error": map[string]string{"code": "PAYLOAD_TOO_LARGE", "message": "Request body exceeds 1MB"}})
			return false
		}
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": map[string]string{"code": "INVALID_JSON", "message": "Invalid JSON body"}})
		return false
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": map[string]string{"code": "INVALID_JSON", "message": "Empty JSON body"}})
		return false
	}

	if err := json.Unmarshal(trimmed, dst); err == nil {
		return true
	}

	// Retry once after coercing numeric-string fields whose Go struct target is numeric.
	coerced, ok := coerceNumericStringsForType(trimmed, reflect.TypeOf(dst))
	if ok {
		if err := json.Unmarshal(coerced, dst); err == nil {
			return true
		}
	}

	writeJSON(w, http.StatusBadRequest, map[string]any{"error": map[string]string{"code": "INVALID_JSON", "message": "Invalid JSON body"}})
	return false
}

func coerceNumericStringsForType(raw []byte, targetType reflect.Type) ([]byte, bool) {
	if targetType == nil {
		return nil, false
	}
	var generic any
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&generic); err != nil {
		return nil, false
	}
	changed := coerceValue(generic, targetType)
	if !changed {
		return nil, false
	}
	out, err := json.Marshal(generic)
	if err != nil {
		return nil, false
	}
	return out, true
}

func derefType(t reflect.Type) reflect.Type {
	for t != nil && t.Kind() == reflect.Ptr {
		t = t.Elem()
	}
	return t
}

func isNumericKind(k reflect.Kind) bool {
	switch k {
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64,
		reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64,
		reflect.Float32, reflect.Float64:
		return true
	default:
		return false
	}
}

func parseJSONNumberString(s string, kind reflect.Kind) (json.Number, bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return "", false
	}
	switch kind {
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		if _, err := strconv.ParseInt(s, 10, 64); err == nil {
			return json.Number(s), true
		}
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		if _, err := strconv.ParseUint(s, 10, 64); err == nil {
			return json.Number(s), true
		}
	case reflect.Float32, reflect.Float64:
		if _, err := strconv.ParseFloat(s, 64); err == nil {
			return json.Number(s), true
		}
	}
	return "", false
}

func jsonFieldMap(t reflect.Type) map[string]reflect.Type {
	out := make(map[string]reflect.Type)
	if t.Kind() != reflect.Struct {
		return out
	}
	for i := 0; i < t.NumField(); i++ {
		f := t.Field(i)
		if !f.IsExported() {
			continue
		}
		if f.Anonymous {
			for k, v := range jsonFieldMap(derefType(f.Type)) {
				out[k] = v
			}
			continue
		}
		name := f.Name
		if tag := f.Tag.Get("json"); tag != "" {
			if tag == "-" {
				continue
			}
			parts := strings.Split(tag, ",")
			if parts[0] != "" {
				name = parts[0]
			}
		}
		out[name] = f.Type
		out[strings.ToLower(name)] = f.Type
	}
	return out
}

func coerceValue(v any, targetType reflect.Type) bool {
	t := derefType(targetType)
	if t == nil {
		return false
	}
	changed := false
	switch node := v.(type) {
	case map[string]any:
		if t.Kind() != reflect.Struct {
			return false
		}
		fields := jsonFieldMap(t)
		for k, val := range node {
			ft, ok := fields[k]
			if !ok {
				ft, ok = fields[strings.ToLower(k)]
			}
			if !ok {
				continue
			}
			dt := derefType(ft)
			if str, isStr := val.(string); isStr && isNumericKind(dt.Kind()) {
				if num, parsed := parseJSONNumberString(str, dt.Kind()); parsed {
					node[k] = num
					changed = true
				}
				continue
			}
			if coerceValue(val, ft) {
				changed = true
			}
		}
	case []any:
		if t.Kind() != reflect.Slice && t.Kind() != reflect.Array {
			return false
		}
		elemType := t.Elem()
		dt := derefType(elemType)
		for i, item := range node {
			if str, isStr := item.(string); isStr && isNumericKind(dt.Kind()) {
				if num, parsed := parseJSONNumberString(str, dt.Kind()); parsed {
					node[i] = num
					changed = true
				}
				continue
			}
			if coerceValue(item, elemType) {
				changed = true
			}
		}
	}
	return changed
}
